import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Glass, glassValue, type GlassOptics } from "@samasante/liquid-glass";
import { DARK, LIGHT } from "../theme";
import { DOT_TILE, usePlaygroundGlass } from "./usePlaygroundGlass";

export { DOT_TILE } from "./usePlaygroundGlass";

const sans =
  "-apple-system, 'SF Pro Display', ui-sans-serif, system-ui, sans-serif";

// The photo tiles include the baked-in tilt. Their dimensions keep the banner
// aligned with the cached background used for refraction.
const STACK = [
  { src: "/frames/tile-1", w: 358, sourceH: 416, h: 196, ml: 0, mb: 8 },
  { src: "/frames/tile-2", w: 346, sourceH: 408, h: 216, ml: -52, mb: 30 },
  { src: "/frames/tile-3", w: 334, sourceH: 398, h: 204, ml: -52, mb: 0 },
  { src: "/frames/tile-4", w: 352, sourceH: 412, h: 216, ml: -52, mb: 26 },
  { src: "/frames/tile-5", w: 340, sourceH: 404, h: 196, ml: -52, mb: 10 },
];

const StageContent: React.FC<{
  dark: boolean;
  contentRef?: React.RefObject<HTMLDivElement | null>;
  // Scale layout dimensions to keep the live view and SVG fallback aligned.
  scale?: number;
}> = ({ dark, scale = 1, contentRef }) => {
  const text = dark ? "#fff" : "#0a0b0d";
  const sub = dark ? "rgba(255,255,255,0.72)" : "rgba(0,0,0,0.6)";
  return (
    <div
      ref={contentRef}
      style={{ position: "absolute", inset: 0, overflow: "hidden" }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 18 * scale,
          padding: `${40 * scale}px ${32 * scale}px`,
          textAlign: "center",
        }}
      >
        {/* photo banner */}
        <div
          style={{
            display: "flex",
            justifyContent: "center",
            alignItems: "flex-end",
          }}
        >
          {STACK.map((t) => (
            <img
              key={t.src}
              src={`${t.src}.webp`}
              srcSet={`${t.src}-small.webp ${t.w / 2}w, ${t.src}.webp ${t.w}w`}
              sizes={`${Math.ceil((t.h * scale * t.w) / t.sourceH)}px`}
              width={t.w}
              height={t.sourceH}
              alt=""
              draggable={false}
              style={{
                height: t.h * scale,
                width: "auto",
                marginLeft: t.ml * scale,
                marginBottom: t.mb * scale,
                display: "block",
              }}
            />
          ))}
        </div>
        {/* real, selectable headline + copy */}
        <div>
          <h1
            style={{
              margin: 0,
              fontFamily: sans,
              fontSize: 88 * scale,
              fontWeight: 600,
              letterSpacing: "-0.05em",
              lineHeight: 1,
              color: text,
            }}
          >
            Liquid glass<span style={{ color: sub }}>.</span>
          </h1>
          <div
            style={{
              margin: `${18 * scale}px auto 0`,
              maxWidth: 520 * scale,
              fontFamily: sans,
              fontSize: 22 * scale,
              fontWeight: 450,
              color: sub,
              lineHeight: 1.5,
            }}
          >
            Real glass refraction for the web. Works in Safari, Firefox and
            Chrome. Zero dependencies.
          </div>
        </div>
      </div>
    </div>
  );
};

// The SVG fallback copies the hero and aligns its dot grid with the page.
const Scene: React.FC<{ dark: boolean; grid: string; scale?: number }> = ({
  dark,
  grid,
  scale = 1,
}) => {
  const t = dark ? DARK : LIGHT;
  return (
    <div
      aria-hidden
      style={{
        position: "absolute",
        inset: 0,
        overflow: "hidden",
        backgroundColor: t.pageBg,
        backgroundImage: t.dots,
        backgroundSize: `${DOT_TILE}px ${DOT_TILE}px`,
        backgroundPosition: grid,
      }}
    >
      <StageContent dark={dark} scale={scale} />
    </div>
  );
};

const STAGE_H = "min(500px, 66vh)";
const REST = { x: 0.5, y: 0.46 };
// Press-to-grow: holding the pointer swells the lens by this factor.
const GROW_SCALE = 1.22;

export const GlassDemo: React.FC<{
  // The panel config: the public optics bag + the demo's editable geometry.
  lens: Partial<GlassOptics> & {
    lensW?: number;
    lensH?: number;
    borderRadius?: number;
  };
  dark: boolean;
  mobile?: boolean;
}> = ({ lens, dark, mobile = false }) => {
  // On phones, shrink the hero content + loupe together so the banner + headline
  // fit a ~390px viewport (the floating controls are hidden there).
  const scale = mobile ? 0.52 : 1;
  const stageRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rectRef = useRef<DOMRect | null>(null);
  const [layout, setLayout] = useState({ key: "", grid: "0px 0px" });
  const base = {
    w: (lens.lensW ?? 150) * 2 * scale,
    h: (lens.lensH ?? 150) * 2 * scale,
    radius: (lens.borderRadius ?? lens.lensW ?? 150) * scale,
  };
  const baseRef = useRef(base);
  baseRef.current = base;
  const x = useMemo(() => glassValue(REST.x), []);
  const y = useMemo(() => glassValue(REST.y), []);
  const lw = useMemo(() => glassValue(base.w), []);
  const lh = useMemo(() => glassValue(base.h), []);
  const lr = useMemo(() => glassValue(base.radius), []);
  const motion = useRef({
    frame: 0,
    last: 0,
    scale: 1,
    pressed: false,
    target: null as { x: number; y: number } | null,
  });
  const reduce = useRef(false);
  const drawRef = useRef<
    (geometry: {
      x: number;
      y: number;
      w: number;
      h: number;
      radius: number;
    }) => void
  >(() => {});

  const step = useCallback(
    function tick(now: number) {
      const m = motion.current;
      m.frame = 0;
      const rect = rectRef.current;
      if (!rect || !rect.width || !rect.height) return;
      const dt = m.last ? Math.min((now - m.last) / (1000 / 60), 3) : 1;
      const approach = (
        value: number,
        target: number,
        ease: number,
        epsilon: number,
      ) => {
        if (reduce.current || Math.abs(target - value) < epsilon) return target;
        return target + (value - target) * Math.pow(1 - ease, dt);
      };
      const clamp = (center: number, half: number) => {
        const edge = Math.min(half, 0.5);
        return Math.max(edge, Math.min(1 - edge, center));
      };
      const targetScale = m.pressed ? GROW_SCALE : 1;
      m.scale = approach(m.scale, targetScale, 0.2, 0.002);
      const w = baseRef.current.w * m.scale;
      const h = baseRef.current.h * m.scale;
      const radius = baseRef.current.radius * m.scale;
      const target = m.target ?? REST;
      const tx = clamp(target.x, w / (2 * rect.width));
      const ty = clamp(target.y, h / (2 * rect.height));
      const nx = m.target ? tx : approach(x.get(), tx, 0.2, 0.0007);
      const ny = m.target ? ty : approach(y.get(), ty, 0.2, 0.0007);

      lw.set(w);
      lh.set(h);
      lr.set(radius);
      x.set(nx);
      y.set(ny);
      drawRef.current({ x: nx, y: ny, w, h, radius });

      if (nx !== tx || ny !== ty || m.scale !== targetScale) {
        m.last = now;
        m.frame = requestAnimationFrame(tick);
      } else {
        m.last = 0;
      }
    },
    [x, y, lw, lh, lr],
  );

  const requestFrame = useCallback(() => {
    const m = motion.current;
    if (!m.frame) m.frame = requestAnimationFrame(step);
  }, [step]);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      rectRef.current = rect;
      const key = [
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        window.devicePixelRatio,
      ].join(",");
      const ox = -(((rect.left % DOT_TILE) + DOT_TILE) % DOT_TILE);
      const oy = -(((rect.top % DOT_TILE) + DOT_TILE) % DOT_TILE);
      setLayout((previous) =>
        previous.key === key ? previous : { key, grid: ox + "px " + oy + "px" },
      );
      requestFrame();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [requestFrame]);

  useEffect(() => {
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => {
      reduce.current = preference.matches;
      requestFrame();
    };
    sync();
    preference.addEventListener("change", sync);
    const m = motion.current;
    return () => {
      preference.removeEventListener("change", sync);
      cancelAnimationFrame(m.frame);
      m.frame = 0;
    };
  }, [requestFrame]);

  useLayoutEffect(
    () => requestFrame(),
    [base.w, base.h, base.radius, requestFrame],
  );

  const { draw, fallback } = usePlaygroundGlass({
    canvas: canvasRef,
    stage: stageRef,
    content: sceneRef,
    lens,
    base,
    maxScale: GROW_SCALE,
    dark,
    layoutKey: layout.key + ":" + scale,
    requestFrame,
  });
  useLayoutEffect(() => {
    drawRef.current = draw;
  }, [draw]);

  const onMove = (event: React.PointerEvent) => {
    if (!event.isPrimary) return;
    const rect = rectRef.current;
    if (!rect || !rect.width || !rect.height) return;
    motion.current.target = {
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height,
    };
    requestFrame();
  };
  const onDown = (event: React.PointerEvent) => {
    if (!event.isPrimary || event.button !== 0) return;
    motion.current.pressed = true;
    onMove(event);
  };
  const releasePress = () => {
    motion.current.pressed = false;
    requestFrame();
  };

  return (
    <div
      ref={stageRef}
      onPointerMove={onMove}
      onPointerDown={onDown}
      onPointerUp={(event) => {
        if (event.isPrimary) releasePress();
      }}
      onPointerCancel={(event) => {
        if (!event.isPrimary) return;
        motion.current.target = null;
        releasePress();
      }}
      onPointerLeave={() => {
        motion.current.target = null;
        releasePress();
      }}
      style={{
        position: "relative",
        flexShrink: 0,
        width: "min(1100px, 94vw)",
        height: mobile ? "min(330px, 42vh)" : STAGE_H,
        touchAction: "none",
        cursor: "crosshair",
        overflow: "hidden",
      }}
    >
      <StageContent dark={dark} scale={scale} contentRef={sceneRef} />
      {fallback ? (
        <Glass
          refract={<Scene dark={dark} grid={layout.grid} scale={scale} />}
          pixelUnits
          behind={(dark ? DARK : LIGHT).pageBg}
          optics={lens}
          center={{ x, y }}
          width={lw}
          height={lh}
          radius={lr}
          style={{ position: "absolute", inset: 0 }}
        />
      ) : (
        <canvas
          ref={canvasRef}
          aria-hidden
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            pointerEvents: "none",
          }}
        />
      )}
    </div>
  );
};
