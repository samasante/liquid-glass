import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  GlassLensParams,
  type GlassOptics,
  DEFAULT_LENS_PARAMS,
  createLensMapGenerator,
} from "./displacement";
import { type GlassValue, isGlassMotionValue, readGlassValue } from "./signal";
import { GlassWebGLRenderer, GlassLensDescriptor } from "./glassWebGL";

/**
 * WebGL glass over a `<video>` or `<canvas>` — the surfaces Safari refuses to
 * apply an SVG filter to. Same lens vocabulary as `<Glass>`; the same generated
 * displacement map drives a GPU shader instead of `feDisplacementMap`.
 */

interface CommonProps {
  lens?: Partial<GlassLensParams>;
  /** Lens half-extents in px (default 90). A motion value animates live in the
   *  draw loop; the (normalised) map is not re-baked mid-animation, so a uniform
   *  size tween rides the descriptor cleanly but an ASPECT change (one axis only)
   *  isn't re-sharpened until the next React render. */
  lensW?: GlassValue;
  lensH?: GlassValue;
  borderRadius?: GlassValue;
  /** Lens centre as a 0..1 fraction of the surface (default 0.5, 0.5). A motion
   *  value animates the lens across the surface without a React re-render (the
   *  lens redraws on motion-value changes even over a paused video). */
  x?: GlassValue;
  y?: GlassValue;
  /** Crisp interactive layer rendered on top of the refracted surface (e.g. a
   *  video player's controls). The same role children play in DOM/panel mode. */
  children?: React.ReactNode;
  /** Cap the device-pixel-ratio of the GL buffers (perf vs. crispness; a higher
   *  cap supersamples the refraction so the magnified content reads smoother).
   *  @default 1.5 */
  maxDpr?: number;
  className?: string;
  style?: React.CSSProperties;
}

/**
 * One lens's GEOMETRY over the shared surface — FULL px, the same units as
 * `<Glass>`'s `width`/`height`/`radius`. Lenses share the surface's optics by
 * default and reuse displacement maps when their shapes and optics match.
 */
export interface GlassSurfaceLens {
  /** Lens size in px (full). */
  w: number;
  h: number;
  /** Corner radius in px. @default min(w, h) / 2 (a pill / circle). */
  radius?: number;
  /** Centre as a 0..1 fraction of the surface. */
  x: number;
  y: number;
  /** Uniform scale about the centre for enter/exit motion. @default 1 */
  scale?: number;
  /** 0..1 fade for enter/exit motion. @default 1 */
  opacity?: number;
  /** Per-lens optics overriding the surface's shared `optics`. Use it to keep a
   *  gentle, flat look on a thin lens (e.g. a scrub track) while round controls
   *  keep a stronger dome. */
  optics?: Partial<GlassOptics>;
}

/** A {@link GlassSurfaceLens} with defaults resolved — what the loop consumes.
 *  Geometry is kept as {@link GlassValue} (raw) and read live in the draw loop so
 *  a motion-value centre/size animates at 60fps without a React re-render (the
 *  single-lens DOM path subscribes the same way). `radius` undefined → the loop
 *  falls back to `min(lensW, lensH)` once the extents are read. */
interface ResolvedLens {
  merged: GlassLensParams;
  lensW: GlassValue;
  lensH: GlassValue;
  radius?: GlassValue;
  x: GlassValue;
  y: GlassValue;
  scale: number;
  opacity: number;
}

const DPR = () =>
  typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

const resolveLens = (spec: {
  lens?: Partial<GlassLensParams>;
  lensW: GlassValue;
  lensH: GlassValue;
  borderRadius?: GlassValue;
  x: GlassValue;
  y: GlassValue;
  scale?: number;
  opacity?: number;
}): ResolvedLens => ({
  merged: { ...DEFAULT_LENS_PARAMS, ...spec.lens },
  lensW: spec.lensW,
  lensH: spec.lensH,
  radius: spec.borderRadius,
  x: spec.x,
  y: spec.y,
  scale: spec.scale ?? 1,
  opacity: spec.opacity ?? 1,
});

/**
 * Drive a {@link GlassWebGLRenderer} from a per-frame source. `getFrame` returns
 * the current frame as a texture source + its intrinsic size, or null to skip.
 * Draw only while visible, and reuse the source texture for lens-only updates.
 */
const useLensRenderer = (
  outRef: React.RefObject<HTMLCanvasElement | null>,
  containerRef: React.RefObject<HTMLElement | null>,
  getFrame: (
    width: number,
    height: number,
  ) => { source: TexImageSource; w: number; h: number } | null,
  specs: ResolvedLens[],
  maxDpr: number,
  driveOnVideoFrames?: HTMLVideoElement | null,
) => {
  const [failed, setFailed] = useState(false);
  const rendererRef = useRef<GlassWebGLRenderer | null>(null);
  const state = useRef(specs);
  state.current = specs;
  const surfaceSize = useRef({ w: 0, h: 0 });
  const requestDraw = useRef(() => {});

  // Keep the renderer and its textures alive when only the output DPR changes.
  useLayoutEffect(() => {
    const out = outRef.current;
    if (!out) return;
    let renderer: GlassWebGLRenderer;
    try {
      renderer = new GlassWebGLRenderer(out);
    } catch (err) {
      // Surface the reason (e.g. a shader compile error on a strict WebGL2
      // backend) instead of silently falling back — otherwise the lens just
      // vanishes with no clue why.
      if (typeof console !== "undefined") {
        console.warn(
          "[liquid-glass] WebGL renderer unavailable, falling back:",
          err,
        );
      }
      setFailed(true);
      return;
    }
    rendererRef.current = renderer;
    return () => {
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [outRef]);

  useLayoutEffect(() => {
    const out = outRef.current;
    const container = containerRef.current;
    const renderer = rendererRef.current;
    if (!out || !container || !renderer) return;
    const dpr = Math.min(DPR(), maxDpr);
    const sync = () => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      surfaceSize.current = { w, h };
      out.style.width = `${w}px`;
      out.style.height = `${h}px`;
      renderer.resize(Math.round(w * dpr), Math.round(h * dpr));
      requestDraw.current();
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(container);
    return () => ro.disconnect();
  }, [outRef, containerRef, maxDpr]);

  const mapShape = (s: ResolvedLens) => {
    const m = s.merged;
    const lensHalfWidth = readGlassValue(s.lensW);
    const lensHalfHeight = readGlassValue(s.lensH);
    return {
      lensHalfWidth,
      lensHalfHeight,
      borderRadius:
        s.radius != null
          ? readGlassValue(s.radius)
          : Math.min(lensHalfWidth, lensHalfHeight),
      depth: m.depth,
      clipToShape: m.clipToShape,
      softEdge: m.softEdge,
      sheenAngle: m.sheenAngle,
      glow: m.glow,
      glowSpread: m.glowSpread,
      glowFalloff: m.glowFalloff,
      sheen: m.sheen,
      sheenWidth: m.sheenWidth,
      sheenFalloff: m.sheenFalloff,
      curvature: m.curvature,
      splay: m.splay,
      bend: m.bend,
      bendWidth: m.bendWidth,
    };
  };
  const maps = specs.map((s) => {
    const shape = mapShape(s);
    const size = s.merged.mapSize;
    return { key: JSON.stringify([size, shape]), shape, size };
  });
  const mapKey = JSON.stringify(maps.map(({ key }) => key));
  const mapRequests = useRef(maps);
  mapRequests.current = maps;
  const mapsRef = useRef(new Map<string, ImageData>());
  const displayedKeys = useRef<string[]>([]);

  useEffect(() => {
    if (failed) return;
    const job = new AbortController();
    const cache = mapsRef.current;
    const requested = new Map(mapRequests.current.map((map) => [map.key, map]));
    const retained = new Set([...requested.keys(), ...displayedKeys.current]);
    for (const [key, pixels] of cache) {
      if (retained.has(key)) continue;
      cache.delete(key);
      rendererRef.current?.releaseDispMap(pixels);
    }
    // Hold maps by lens slot until their replacements arrive, then release
    // textures for any shapes that are no longer in use.
    const timer = setTimeout(
      async () => {
        for (const { key, shape, size } of requested.values()) {
          if (job.signal.aborted) return;
          if (cache.has(key)) continue;
          const generator = createLensMapGenerator(size);
          const pixels = await generator.rasterize(shape, job.signal);
          if (!pixels || job.signal.aborted) return;
          cache.set(key, pixels);
          requestDraw.current();
        }
        for (const [key, pixels] of cache) {
          if (requested.has(key)) continue;
          cache.delete(key);
          rendererRef.current?.releaseDispMap(pixels);
        }
      },
      cache.size ? 48 : 0,
    );
    return () => {
      clearTimeout(timer);
      job.abort();
    };
  }, [failed, mapKey]);

  // A React commit, a motion-value change, or a fresh map can all invalidate
  // a still frame without requiring a new source texture.
  useEffect(() => {
    requestDraw.current();
    const values = new Set(
      specs.flatMap((s) => [s.x, s.y, s.lensW, s.lensH, s.radius]),
    );
    const unsubscribes = [...values].flatMap((value) =>
      value != null && isGlassMotionValue(value)
        ? [value.on("change", () => requestDraw.current())]
        : [],
    );
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
  });

  useEffect(() => {
    if (failed) return;
    const container = containerRef.current;
    if (!container) return;
    const video = driveOnVideoFrames;
    const useVideoFrames =
      typeof video?.requestVideoFrameCallback === "function";
    let inViewport = typeof IntersectionObserver === "undefined";
    let active = false;
    let raf: number | null = null;
    let videoCallback: number | null = null;
    let dirty = true;
    let sourceDirty = true;
    let lastFrame: number | undefined;

    function schedule() {
      if (active && raf === null) raf = requestAnimationFrame(draw);
    }
    function invalidate() {
      dirty = true;
      schedule();
    }
    function markSourceDirty() {
      sourceDirty = true;
      invalidate();
    }
    function videoFrame() {
      videoCallback = null;
      if (!active || !video) return;
      markSourceDirty();
      videoCallback = video.requestVideoFrameCallback(videoFrame);
    }
    function draw() {
      raf = null;
      const renderer = rendererRef.current;
      if (!active || !renderer) return;
      const { w: cw, h: ch } = surfaceSize.current;
      if (video && !useVideoFrames && video.readyState >= 2) {
        const frame =
          video.getVideoPlaybackQuality?.().totalVideoFrames ||
          video.currentTime;
        if (lastFrame !== frame) {
          sourceDirty = true;
          dirty = true;
          lastFrame = frame;
        }
      }
      const frame =
        (dirty || !video) && cw > 0 && ch > 0 ? getFrame(cw, ch) : null;
      if (frame && frame.w > 0 && frame.h > 0) {
        // Displacement scale — MUST match the DOM `<Glass>` path for parity. The
        // SVG path scales the obb-fraction scaleX/scaleY by the SURFACE (filter
        // region) diagonal, NOT the lens, applying each axis separately (via the
        // map colour-matrix). So divide by cw/ch to land the same per-axis PIXEL
        // displacement — `surfNorm/cw` cancels to surface-relative, and using the
        // per-axis scaleX/scaleY (not their max) keeps anisotropic lenses correct.
        const surfNorm = Math.sqrt((cw * cw + ch * ch) / 2);
        const descs: GlassLensDescriptor[] = state.current.map((s, i) => {
          // Read geometry live each frame, so a motion-value centre/size animates
          // at 60fps (the same reactivity the DOM path gives geometry props).
          const lw = readGlassValue(s.lensW);
          const lh = readGlassValue(s.lensH);
          const rad =
            s.radius != null ? readGlassValue(s.radius) : Math.min(lw, lh);
          const sx = readGlassValue(s.x);
          const sy = readGlassValue(s.y);
          const ehw = lw * s.scale;
          const ehh = lh * s.scale;
          const nextKey = mapRequests.current[i].key;
          if (mapsRef.current.has(nextKey)) displayedKeys.current[i] = nextKey;
          const ownMap = mapsRef.current.get(displayedKeys.current[i]);
          const flat = !ownMap;
          return {
            originX: (sx * cw - ehw) / cw,
            originY: 1 - (sy * ch + ehh) / ch,
            sizeX: (2 * ehw) / cw,
            sizeY: (2 * ehh) / ch,
            scaleX: flat
              ? 0
              : ((s.merged.scaleX ?? s.merged.strength) * surfNorm) / cw,
            scaleY: flat
              ? 0
              : ((s.merged.scaleY ?? s.merged.strength) * surfNorm) / ch,
            dispersion: s.merged.dispersion,
            specular: s.merged.specular,
            sheenAngle: s.merged.sheenAngle,
            blur: s.merged.frost,
            cornerRadius: (rad * s.scale) / cw,
            opacity: s.opacity,
            brightness: s.merged.brightness,
            dispMap: ownMap,
          };
        });
        displayedKeys.current.length = descs.length;
        renderer.render(
          frame.source,
          frame.w,
          frame.h,
          descs,
          !video || sourceDirty,
        );
        dirty = false;
        sourceDirty = false;
      }
      if (!video || (!useVideoFrames && !video.paused && !video.ended))
        schedule();
    }

    function syncVisibility() {
      const next = inViewport && !document.hidden;
      if (next === active) return;
      active = next;
      if (active) {
        markSourceDirty();
        if (useVideoFrames && video)
          videoCallback = video.requestVideoFrameCallback(videoFrame);
      } else {
        if (raf !== null) cancelAnimationFrame(raf);
        if (videoCallback !== null)
          video?.cancelVideoFrameCallback?.(videoCallback);
        raf = videoCallback = null;
      }
    }

    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(([entry]) => {
            inViewport = entry.isIntersecting;
            syncVisibility();
          })
        : null;
    observer?.observe(container);
    requestDraw.current = invalidate;
    const sourceEvents = ["loadeddata", "seeked", "resize"];
    sourceEvents.forEach((event) =>
      video?.addEventListener(event, markSourceDirty),
    );
    video?.addEventListener("play", invalidate);
    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
    return () => {
      inViewport = false;
      syncVisibility();
      observer?.disconnect();
      requestDraw.current = () => {};
      sourceEvents.forEach((event) =>
        video?.removeEventListener(event, markSourceDirty),
      );
      video?.removeEventListener("play", invalidate);
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, [failed, getFrame, containerRef, driveOnVideoFrames]);

  return failed;
};

export interface GlassSurfaceProps extends CommonProps {
  /** A video URL to refract. Pass this OR `draw`. */
  src?: string;
  /** A per-frame canvas painter to refract (a generative scene). Pass this OR
   *  `src`. `t` is milliseconds since mount. */
  draw?: (ctx: CanvasRenderingContext2D, t: number) => void;

  // ── Video options (ignored when you pass `draw`) ──
  poster?: string;
  loop?: boolean;
  muted?: boolean;
  autoPlay?: boolean;
  /** Required for cross-origin video (the frame texture taints otherwise). */
  crossOrigin?: "anonymous" | "use-credentials";
  /** Controlled play/pause. Omit for the default autoplay-loop; set it to drive
   *  playback from your own UI (a play/pause control). */
  paused?: boolean;
  /** Ref to the underlying `<video>`. Read `currentTime`/`duration`, listen for
   *  `timeupdate`, or seek, to build your own transport (a scrub bar). */
  videoRef?: React.Ref<HTMLVideoElement>;
  /** Draw MANY lenses over one video from one renderer (a player whose every
   *  control is its own glass lens). FULL-px geometry per lens; all lenses share
   *  one look (the surface's `lens`/`optics`) and one displacement map, so you
   *  vary only position, size, `scale`, and `opacity`. Overrides the single-lens
   *  geometry props. */
  lenses?: GlassSurfaceLens[];

  // ── Canvas options (ignored when you pass `src`) ──
  /** Source canvas resolution (defaults to the surface size). */
  width?: number;
  height?: number;
}

/**
 * One liquid-glass lens over a `<video>` or a `<canvas>`, drawn with WebGL (the
 * surfaces Safari refuses to apply an SVG filter to). It's the same lens
 * vocabulary as `<Glass>`; the same generated displacement map drives a GPU
 * shader instead of `feDisplacementMap`.
 *
 * Pass `src` for a video, or `draw` for a per-frame canvas scene — one component,
 * either source, so you don't pick a different element per medium:
 *
 * ```tsx
 * <GlassSurface src="/clip.mp4" lensW={60} lensH={60} />
 * <GlassSurface draw={(ctx, t) => { …paint a frame… }} />
 * ```
 */
export const GlassSurface: React.FC<GlassSurfaceProps> = ({
  src,
  draw,
  poster,
  loop = true,
  muted = true,
  autoPlay = true,
  crossOrigin,
  paused,
  videoRef: externalVideoRef,
  lenses,
  width,
  height,
  lens,
  lensW = 90,
  lensH = 90,
  borderRadius,
  x = 0.5,
  y = 0.5,
  maxDpr = 1.5,
  className,
  style,
  children,
}) => {
  const isVideo = src != null;
  const containerRef = useRef<HTMLDivElement>(null);
  const outRef = useRef<HTMLCanvasElement>(null);

  // Video source state.
  const videoRef = useRef<HTMLVideoElement>(null);
  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  // Callback ref: keep our internal ref AND forward the element to the caller.
  const setVideoEl = React.useCallback(
    (el: HTMLVideoElement | null) => {
      videoRef.current = el;
      if (typeof externalVideoRef === "function") externalVideoRef(el);
      else if (externalVideoRef)
        (
          externalVideoRef as React.MutableRefObject<HTMLVideoElement | null>
        ).current = el;
    },
    [externalVideoRef],
  );

  // Canvas source state (an offscreen canvas the `draw` callback paints into).
  const srcRef = useRef<HTMLCanvasElement | null>(null);
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const startRef = useRef(0);
  if (!isVideo && !srcRef.current && typeof document !== "undefined") {
    srcRef.current = document.createElement("canvas");
  }

  // Multi-lens (video player): each `lenses` entry is FULL-px geometry sharing
  // the surface's one `optics` look; map full→half-extent for the internal loop
  // (`radius` is already a full-px corner). Single lens: the adapter already
  // halved width→lensW, so pass straight through.
  const specs = (
    lenses && lenses.length
      ? lenses.map((l) => ({
          // Merge per-lens overrides before resolving the geometry and map.
          lens: l.optics ? { ...lens, ...l.optics } : lens,
          lensW: l.w / 2,
          lensH: l.h / 2,
          borderRadius: l.radius,
          x: l.x,
          y: l.y,
          scale: l.scale,
          opacity: l.opacity,
        }))
      : [{ lens, lensW, lensH, borderRadius, x, y }]
  ).map(resolveLens);

  useEffect(() => {
    if (isVideo) setVideo(videoRef.current);
  }, [isVideo]);

  // Controlled playback (video only, and only when `paused` is supplied).
  useEffect(() => {
    const v = videoRef.current;
    if (!isVideo || !v || paused === undefined) return;
    if (paused) v.pause();
    else void v.play().catch(() => {});
  }, [isVideo, paused]);

  const getFrame = React.useCallback(
    (cssWidth: number, cssHeight: number) => {
      if (isVideo) {
        const v = videoRef.current;
        if (!v || v.readyState < 2) return null;
        return { source: v, w: v.videoWidth, h: v.videoHeight };
      }
      const c = srcRef.current;
      if (!c || !drawRef.current) return null;
      const w = width ?? cssWidth;
      const h = height ?? cssHeight;
      if (w === 0 || h === 0) return null;
      if (c.width !== w || c.height !== h) {
        c.width = w;
        c.height = h;
      }
      const ctx = c.getContext("2d");
      if (!ctx) return null;
      if (startRef.current === 0) startRef.current = performance.now();
      drawRef.current(ctx, performance.now() - startRef.current);
      return { source: c, w, h };
    },
    [isVideo, width, height],
  );

  const failed = useLensRenderer(
    outRef,
    containerRef,
    getFrame,
    specs,
    maxDpr,
    isVideo ? video : null,
  );

  return (
    <div
      ref={containerRef}
      className={className}
      style={{ position: "relative", overflow: "hidden", ...style }}
    >
      {isVideo && (
        <video
          ref={setVideoEl}
          src={src}
          poster={poster}
          loop={loop}
          muted={muted}
          autoPlay={autoPlay}
          playsInline
          crossOrigin={crossOrigin}
          style={{
            position: "absolute",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "cover",
            // Hidden behind the (opaque) output canvas when WebGL works; shown as
            // the graceful fallback when it doesn't.
            visibility: failed ? "visible" : "hidden",
          }}
        />
      )}
      <canvas
        ref={outRef}
        style={{
          position: "absolute",
          inset: 0,
          pointerEvents: "none",
          display: failed ? "none" : "block",
        }}
      />
      {!isVideo && failed && (
        <div
          style={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            color: "#888",
            font: "13px system-ui",
          }}
        >
          WebGL unavailable
        </div>
      )}
      {/* Crisp interactive overlay on top of the refracted surface (the canvas is
          pointerEvents:none, so children here are clickable). This is the same
          role children play in DOM/panel mode: `<Glass src><Controls/></Glass>`. */}
      {children != null && (
        <div style={{ position: "absolute", inset: 0 }}>{children}</div>
      )}
    </div>
  );
};
