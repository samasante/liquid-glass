import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  createLensMapGenerator,
  DEFAULT_LENS_PARAMS,
  DISPERSION_SPREAD,
  type GlassOptics,
} from "../../../src/displacement";
import { GlassWebGLRenderer } from "../../../src/glassWebGL";
import { DARK, LIGHT } from "../theme";

export const DOT_TILE = 23;

interface LensGeometry {
  x: number;
  y: number;
  w: number;
  h: number;
  radius: number;
}

interface Options {
  canvas: RefObject<HTMLCanvasElement | null>;
  stage: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLDivElement | null>;
  lens: Partial<GlassOptics>;
  base: Pick<LensGeometry, "w" | "h" | "radius">;
  maxScale: number;
  dark: boolean;
  layoutKey: string;
  requestFrame: () => void;
}

function paintDots(
  ctx: CanvasRenderingContext2D,
  rect: DOMRect,
  dark: boolean,
) {
  const tile = document.createElement("canvas");
  tile.width = tile.height = DOT_TILE;
  const tileContext = tile.getContext("2d")!;
  const half = DOT_TILE / 2;
  const outer = dark ? 1.6 : 1.7;
  const tint = dark ? "rgba(220,228,246,0.16)" : "rgba(58,86,210,0.2)";
  const dot = tileContext.createRadialGradient(
    half,
    half,
    0,
    half,
    half,
    outer,
  );
  dot.addColorStop((dark ? 1.1 : 1.2) / outer, tint);
  dot.addColorStop(1, "transparent");
  tileContext.fillStyle = dot;
  tileContext.fillRect(0, 0, DOT_TILE, DOT_TILE);
  const pattern = ctx.createPattern(tile, "repeat");
  if (!pattern) return;
  ctx.save();
  ctx.translate(-rect.left, -rect.top);
  ctx.fillStyle = pattern;
  ctx.fillRect(rect.left, rect.top, rect.width, rect.height);
  ctx.restore();
}

// Use the original DOM's text positions and line wraps, so only the lens needs
// a raster copy and the page outside it keeps native text and layout.
function paintText(
  ctx: CanvasRenderingContext2D,
  content: HTMLElement,
  rect: DOMRect,
) {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.textContent ?? "";
    if (!text.trim() || !node.parentElement) continue;
    const style = getComputedStyle(node.parentElement);
    ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    ctx.fillStyle = style.color;
    if ("letterSpacing" in ctx)
      ctx.letterSpacing =
        style.letterSpacing === "normal" ? "0px" : style.letterSpacing;
    const metrics = ctx.measureText(text);
    let line = "";
    let left = 0;
    let top = 0;
    let bottom = 0;
    const paintLine = () => {
      if (!line) return;
      const ascent =
        metrics.fontBoundingBoxAscent ?? metrics.actualBoundingBoxAscent;
      const descent =
        metrics.fontBoundingBoxDescent ?? metrics.actualBoundingBoxDescent;
      ctx.fillText(
        line,
        left - rect.left,
        (top + bottom + ascent - descent) / 2 - rect.top,
      );
    };
    for (let i = 0; i < text.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const bounds = range.getBoundingClientRect();
      if (!bounds.width) continue;
      if (line && Math.abs(bounds.top - top) > 0.5) {
        paintLine();
        line = "";
      }
      if (!line) {
        left = bounds.left;
        top = bounds.top;
        bottom = bounds.bottom;
      }
      line += text[i];
    }
    paintLine();
  }
}

function snapshotScene(
  source: HTMLCanvasElement,
  content: HTMLElement,
  rect: DOMRect,
  ratio: number,
  dark: boolean,
) {
  source.width = Math.max(1, Math.round(rect.width * ratio));
  source.height = Math.max(1, Math.round(rect.height * ratio));
  const ctx = source.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("Unable to rasterize the playground scene");
  ctx.setTransform(
    source.width / rect.width,
    0,
    0,
    source.height / rect.height,
    0,
    0,
  );
  ctx.fillStyle = (dark ? DARK : LIGHT).pageBg;
  ctx.fillRect(0, 0, rect.width, rect.height);
  paintDots(ctx, rect, dark);
  for (const img of content.querySelectorAll("img")) {
    if (!img.complete || !img.naturalWidth) continue;
    const bounds = img.getBoundingClientRect();
    ctx.drawImage(
      img,
      bounds.left - rect.left,
      bounds.top - rect.top,
      bounds.width,
      bounds.height,
    );
  }
  paintText(ctx, content, rect);
}

type Surface = {
  renderer: GlassWebGLRenderer;
  source: HTMLCanvasElement;
  dirty: boolean;
  rect?: DOMRect;
  ratio: number;
};

export function usePlaygroundGlass({
  canvas,
  stage,
  content,
  lens,
  base,
  maxScale,
  dark,
  layoutKey,
  requestFrame,
}: Options) {
  const surface = useRef<Surface | null>(null);
  const map = useRef<ImageData | null>(null);
  const [fallback, setFallback] = useState(false);
  const optics = { ...DEFAULT_LENS_PARAMS, ...lens };
  const latest = useRef({ optics, dark, base });
  latest.current = { optics, dark, base };

  const invalidateSource = useCallback(() => {
    if (!surface.current) return;
    surface.current.dirty = true;
    requestFrame();
  }, [requestFrame]);

  useLayoutEffect(() => {
    const out = canvas.current;
    const root = content.current;
    if (!out || !root) return;
    let renderer: GlassWebGLRenderer;
    try {
      renderer = new GlassWebGLRenderer(out, true);
    } catch {
      setFallback(true);
      return;
    }
    const entry = {
      renderer,
      source: document.createElement("canvas"),
      ratio: Math.min(window.devicePixelRatio || 1, 1.5),
      dirty: true,
    };
    surface.current = entry;
    const fail = () => {
      renderer.dispose();
      surface.current = null;
      setFallback(true);
    };
    out.addEventListener("webglcontextlost", fail);
    root.addEventListener("load", invalidateSource, true);
    requestFrame();
    return () => {
      root.removeEventListener("load", invalidateSource, true);
      out.removeEventListener("webglcontextlost", fail);
      renderer.dispose();
      if (surface.current === entry) surface.current = null;
    };
  }, [canvas, content, invalidateSource, requestFrame]);

  useLayoutEffect(invalidateSource, [invalidateSource, layoutKey, dark]);

  const shape = {
    ...optics,
    lensHalfWidth: base.w / 2,
    lensHalfHeight: base.h / 2,
    borderRadius: base.radius,
  };
  const shapeKey = JSON.stringify([
    shape.lensHalfWidth,
    shape.lensHalfHeight,
    shape.borderRadius,
    shape.mapSize,
    shape.depth,
    shape.clipToShape,
    shape.softEdge,
    shape.sheenAngle,
    shape.glow,
    shape.glowSpread,
    shape.glowFalloff,
    shape.sheen,
    shape.sheenWidth,
    shape.sheenFalloff,
    shape.curvature,
    shape.splay,
    shape.bend,
    shape.bendWidth,
  ]);
  useEffect(() => {
    if (fallback) return;
    const job = new AbortController();
    const timer = setTimeout(
      async () => {
        const image = await createLensMapGenerator(shape.mapSize).rasterize(
          shape,
          job.signal,
        );
        if (job.signal.aborted || !image) return;
        const cache = surface.current;
        if (!cache) return;
        if (map.current) cache.renderer.releaseDispMap(map.current);
        map.current = image;
        requestFrame();
      },
      map.current ? 48 : 0,
    );
    return () => {
      clearTimeout(timer);
      job.abort();
    };
    // The fingerprint excludes uniforms and other inputs that leave the map unchanged.
  }, [shapeKey, fallback, requestFrame]);

  useLayoutEffect(
    () => requestFrame(),
    [
      requestFrame,
      optics.strength,
      optics.scaleX,
      optics.scaleY,
      optics.dispersion,
      optics.specular,
      optics.sheenAngle,
      optics.frost,
      optics.brightness,
    ],
  );

  const draw = useCallback(
    (geometry: LensGeometry) => {
      const cache = surface.current;
      const root = content.current;
      const element = stage.current;
      const out = canvas.current;
      if (!cache || !root || !element || !out || !map.current) return;
      const { renderer, source, dirty } = cache;
      const { optics: material, dark: isDark, base } = latest.current;
      try {
        if (dirty || !cache.rect) {
          const rect = element.getBoundingClientRect();
          if (!rect.width || !rect.height) return;
          cache.rect = rect;
          cache.ratio = Math.min(window.devicePixelRatio || 1, 1.5);
          snapshotScene(source, root, rect, cache.ratio, isDark);
        }
        const { width, height } = cache.rect;
        // Only the moving lens needs a composited layer. Keep its backing
        // buffer large enough for the press animation to avoid reallocating it.
        const sceneW = Math.round(width);
        const sceneH = Math.round(height);
        const w = Math.min(sceneW, Math.ceil(base.w * maxScale) + 4);
        const h = Math.min(sceneH, Math.ceil(base.h * maxScale) + 4);
        const left = Math.max(0, Math.min(sceneW - w, Math.round(geometry.x * sceneW - w / 2)));
        const top = Math.max(0, Math.min(sceneH - h, Math.round(geometry.y * sceneH - h / 2)));
        renderer.resize(w, h);
        out.style.width = w * width / sceneW + "px";
        out.style.height = h * height / sceneH + "px";
        out.style.transform = `translate3d(${left * width / sceneW}px, ${top * height / sceneH}px, 0)`;
        const norm = Math.hypot(width, height) / Math.SQRT2;
        const maxDisplacement =
          (Math.max(geometry.w, geometry.h) * 0.6) /
          (1 + DISPERSION_SPREAD * material.dispersion);
        renderer.render(
          source,
          source.width,
          source.height,
          [
            {
              originX: geometry.x - geometry.w / (2 * width),
              originY: 1 - geometry.y - geometry.h / (2 * height),
              sizeX: geometry.w / width,
              sizeY: geometry.h / height,
              scaleX:
                Math.min(
                  (material.scaleX ?? material.strength) * norm,
                  maxDisplacement,
                ) / width,
              scaleY:
                Math.min(
                  (material.scaleY ?? material.strength) * norm,
                  maxDisplacement,
                ) / height,
              cornerRadius: geometry.radius / width,
              dispersion: material.dispersion,
              specular: material.specular,
              sheenAngle: material.sheenAngle,
              brightness: material.brightness,
              blur: material.frost * cache.ratio,
              dispMap: map.current,
            },
          ],
          dirty,
          { x: -left, y: top + h - sceneH, width: sceneW, height: sceneH },
        );
        cache.dirty = false;
      } catch {
        renderer.dispose();
        surface.current = null;
        setFallback(true);
      }
    },
    [canvas, content, stage, maxScale],
  );

  return { fallback, draw };
}
