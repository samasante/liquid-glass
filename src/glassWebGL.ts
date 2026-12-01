/**
 * WebGL renderer for the liquid-glass lens over a `<video>` or `<canvas>`.
 *
 * Safari refuses to apply an SVG `filter: url()` to a live `<video>` (it
 * composites video on the GPU and never hands the frames to the filter
 * pipeline), so the DOM `<Glass>` path silently no-ops there. This renderer does
 * the same refraction on the GPU instead: it uploads each source frame as a
 * texture, samples the SAME displacement map our {@link createLensMapGenerator}
 * produces (R = X displacement, G = Y, B = specular), and runs a fragment shader
 * that mirrors the SVG filter chain — displacement, chromatic RGB-split, specular
 * lift — compositing the lens over the untouched source outside it.
 *
 * One renderer owns one WebGL2 context + one source texture + one output canvas,
 * and can draw MANY lenses from the one frame (each its own
 * {@link GlassLensDescriptor}). The displacement map is uploaded only when the
 * lens SHAPE changes; per-frame motion rides the uniforms.
 */

/** One lens to draw this frame, in normalized surface UV (origin bottom-left). */
export interface GlassLensDescriptor {
  /** Lens bottom-left as a 0..1 fraction of the surface. */
  originX: number;
  originY: number;
  /** Lens size as a 0..1 fraction of the surface. */
  sizeX: number;
  sizeY: number;
  /** Displacement scale in 0..1 UV units, per axis. */
  scaleX: number;
  scaleY: number;
  /** RGB-split strength — the `dispersion` lens param. */
  dispersion: number;
  /** Specular-highlight strength (our `specular`). */
  specular: number;
  /** Light direction in degrees (0 = left, 90 = top). */
  sheenAngle?: number;
  /** Frost: gaussian blur of the refracted source inside the lens, in px (our
   *  `frost`). 0 = a clear lens; higher reads as frosted "liquid" glass. */
  blur: number;
  /** Corner radius as a 0..1 fraction of the SURFACE WIDTH. Drives the in-shader
   *  rounded-rect coverage that anti-aliases the lens silhouette. When omitted
   *  the lens is a sharp (AA'd) rectangle. */
  cornerRadius?: number;
  /** 0..1 fade for enter/exit animation (multiplies the lens coverage). The
   *  un-lensed source still shows underneath, so the lens dissolves cleanly into
   *  the backdrop. @default 1 */
  opacity?: number;
  /** White (>0) / black (<0) veil over the lens — the DOM path's `brightness`.
   *  @default 0 */
  brightness?: number;
  /** Per-lens displacement map. Lenses of different SHAPES (a round button vs a
   *  wide-thin scrub track) need their own map, or a non-square lens sampling the
   *  shared (square) map refracts as a stretched ellipse. Omit → the shared map
   *  set by {@link GlassWebGLRenderer.setDisplacementMap}. Cached by image identity. */
  dispMap?: TexImageSource;
}

const VERT = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  // a_pos is a -1..1 fullscreen quad; v_uv is bottom-left-origin 0..1, which
  // (with UNPACK_FLIP_Y on the textures) samples the source upright. The lens
  // descriptor is supplied in this same bottom-left space by the component.
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// Pass 0: blit the raw source (top-left-origin sampling via 1 - y on upload-flip).
const BLIT_FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 o;
uniform sampler2D u_src;
void main() {
  vec4 source = texture(u_src, v_uv);
  o = vec4(source.rgb * source.a, source.a);
}`;

// Separable Gaussian blur for the frosted-glass pass (σ≈2.2, 9 taps). Run once
// horizontally then once vertically into a ping-pong target; the lens samples the
// result as the frosted copy. `u_step` is one blur step along the pass axis.
const BLUR_FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 o;
uniform sampler2D u_src;
uniform vec2 u_step;
void main() {
  vec4 c = texture(u_src, v_uv) * 0.1857;
  c += (texture(u_src, v_uv + u_step)       + texture(u_src, v_uv - u_step))       * 0.1671;
  c += (texture(u_src, v_uv + 2.0 * u_step) + texture(u_src, v_uv - 2.0 * u_step)) * 0.1227;
  c += (texture(u_src, v_uv + 3.0 * u_step) + texture(u_src, v_uv - 3.0 * u_step)) * 0.0768;
  c += (texture(u_src, v_uv + 4.0 * u_step) + texture(u_src, v_uv - 4.0 * u_step)) * 0.0414;
  o = c;
}`;

// Pass 1..N: refract the source and composite each lens with SDF coverage.
const LENS_FRAG = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 o;
uniform sampler2D u_src;
uniform sampler2D u_blur;
uniform sampler2D u_disp;
uniform vec2 u_origin;
uniform vec2 u_size;
uniform vec2 u_scale;
uniform vec2 u_lenspx;
uniform vec2 u_pixel;
uniform vec2 u_light;
uniform float u_radiuspx;
uniform float u_dispersion;
uniform float u_sheen;
uniform float u_frost;
uniform float u_opacity;
uniform float u_brightness;

vec3 frosted(vec2 p, float mixAmt) {
  vec3 raw = texture(u_src, p).rgb;
  return mixAmt > 0.0 ? mix(raw, texture(u_blur, p).rgb, mixAmt) : raw;
}

void main() {
  vec2 lensUV = (v_uv - u_origin) / u_size;
  vec2 p = (lensUV - 0.5) * u_lenspx;
  float shortSide = min(u_lenspx.x, u_lenspx.y);
  float radius = clamp(u_radiuspx, 0.0, shortSide * 0.5);
  vec2 q = abs(p) - u_lenspx * 0.5 + radius;
  vec2 corner = max(q, 0.0);
  float cornerDistance = length(corner);
  float sdf = min(max(q.x, q.y), 0.0) + cornerDistance - radius;
  float coverage = (1.0 - smoothstep(-1.0, 1.0, sdf)) * u_opacity;
  if (coverage <= 0.0) discard;

  float inside = max(0.0, -sdf);
  float bevelWidth = clamp(shortSide * 0.065, 2.0, 15.0);
  float bevel = 1.0 - smoothstep(0.0, bevelWidth, inside);
  vec3 field = texture(u_disp, clamp(lensUV, 0.0, 1.0)).rgb;
  // The shared SVG map's green axis points down while the source UV points up.
  const float neutral = 128.0 / 255.0;
  vec2 disp = (field.rg - neutral) * u_scale * vec2(1.0, -1.0);
  vec2 refractedUV = v_uv + disp;
  // Split about green so dispersion leaves the average refraction in place.
  vec2 fringe = disp * (u_dispersion * 0.11 * mix(0.16, 1.0, bevel));
  vec3 lensCol = frosted(refractedUV, u_frost);
  if (u_dispersion > 0.0) {
    lensCol.r = frosted(refractedUV + fringe, u_frost).r;
    lensCol.b = frosted(refractedUV - fringe, u_frost).b;
  }
  float glow = clamp(u_sheen * max(0.0, field.b - neutral) * 0.44, 0.0, 0.55);
  lensCol = mix(lensCol, vec3(1.0), glow);

  if (bevel > 0.0 && u_sheen > 0.0) {
    vec2 normal = cornerDistance > 0.0001
      ? corner / cornerDistance
      : (q.x > q.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0));
    normal *= mix(vec2(-1.0), vec2(1.0), step(vec2(0.0), p));
    float facing = dot(normal, u_light);
    float key = pow(max(0.0, facing), 3.0);
    float bounce = pow(max(0.0, -facing), 4.0);
    float rim = 1.0 - smoothstep(0.0, max(1.6, bevelWidth * 0.32), inside);
    // Pick up color from outside the shape, along the bevel's outward normal.
    vec3 surround = texture(u_src, v_uv + normal * u_pixel * bevelWidth * 1.6).rgb;
    vec3 reflected = mix(surround, vec3(1.0), 0.68);
    float shine = u_sheen * (rim * (0.055 + 0.78 * key + 0.28 * bounce) + 0.13 * bevel * key);
    lensCol *= 1.0 - clamp(0.14 * u_sheen * bounce * bevel * (1.0 - rim), 0.0, 0.22);
    lensCol = mix(lensCol, reflected, clamp(shine, 0.0, 0.8));
  }

  if (u_brightness > 0.0) lensCol = mix(lensCol, vec3(1.0), clamp(u_brightness, 0.0, 1.0));
  else if (u_brightness < 0.0) lensCol = mix(lensCol, vec3(0.0), clamp(-u_brightness, 0.0, 1.0));
  o = vec4(lensCol, coverage);
}`;

const compile = (gl: WebGL2RenderingContext, type: number, src: string) => {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`glass-webgl shader: ${log}`);
  }
  return sh;
};

const link = (gl: WebGL2RenderingContext, vsSrc: string, fsSrc: string) => {
  const p = gl.createProgram()!;
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.bindAttribLocation(p, 0, "a_pos");
  gl.linkProgram(p);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p);
    gl.deleteProgram(p);
    throw new Error(`glass-webgl link: ${log}`);
  }
  return p;
};

export class GlassWebGLRenderer {
  private gl: WebGL2RenderingContext;
  private blit: WebGLProgram;
  private lens: WebGLProgram;
  private blur: WebGLProgram;
  private srcTex: WebGLTexture;
  private dispTex: WebGLTexture;
  // Per-lens displacement maps (different lens SHAPES need their own), keyed by
  // the image identity so each is uploaded to its own texture exactly once.
  private dispCache = new Map<TexImageSource, WebGLTexture>();
  private blurTex: [WebGLTexture, WebGLTexture]; // ping-pong frost targets
  private fbo: [WebGLFramebuffer, WebGLFramebuffer];
  private blurW = 0;
  private blurH = 0;
  private quad: WebGLBuffer;
  private uLens: Record<string, WebGLUniformLocation | null>;
  private uBlur: Record<string, WebGLUniformLocation | null>;
  private uBlitSrc: WebGLUniformLocation | null;
  private srcW = 0;
  private srcH = 0;
  private source: TexImageSource | null = null;
  private frostRadius = -1;
  private disposed = false;

  constructor(
    canvas: HTMLCanvasElement,
    private readonly lensOnly = false,
  ) {
    const gl = canvas.getContext("webgl2", {
      premultipliedAlpha: true,
      alpha: true,
      antialias: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error("webgl2 unavailable");
    this.gl = gl;
    this.blit = link(gl, VERT, BLIT_FRAG);
    this.lens = link(gl, VERT, LENS_FRAG);
    this.blur = link(gl, VERT, BLUR_FRAG);

    this.quad = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const makeTex = () => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      return t;
    };
    this.srcTex = makeTex();
    this.dispTex = makeTex();
    this.blurTex = [makeTex(), makeTex()];
    this.fbo = [gl.createFramebuffer()!, gl.createFramebuffer()!];

    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true); // sources are top-down
    gl.bindTexture(gl.TEXTURE_2D, this.dispTex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([128, 128, 128, 255]),
    );

    this.uBlitSrc = gl.getUniformLocation(this.blit, "u_src");
    this.uBlur = {
      src: gl.getUniformLocation(this.blur, "u_src"),
      step: gl.getUniformLocation(this.blur, "u_step"),
    };
    this.uLens = {
      src: gl.getUniformLocation(this.lens, "u_src"),
      blur: gl.getUniformLocation(this.lens, "u_blur"),
      disp: gl.getUniformLocation(this.lens, "u_disp"),
      origin: gl.getUniformLocation(this.lens, "u_origin"),
      size: gl.getUniformLocation(this.lens, "u_size"),
      scale: gl.getUniformLocation(this.lens, "u_scale"),
      lenspx: gl.getUniformLocation(this.lens, "u_lenspx"),
      radiuspx: gl.getUniformLocation(this.lens, "u_radiuspx"),
      pixel: gl.getUniformLocation(this.lens, "u_pixel"),
      light: gl.getUniformLocation(this.lens, "u_light"),
      dispersion: gl.getUniformLocation(this.lens, "u_dispersion"),
      specular: gl.getUniformLocation(this.lens, "u_sheen"),
      frost: gl.getUniformLocation(this.lens, "u_frost"),
      opacity: gl.getUniformLocation(this.lens, "u_opacity"),
      brightness: gl.getUniformLocation(this.lens, "u_brightness"),
    };
  }

  /** (Re)allocate the ping-pong frost targets. */
  private ensureBlurTargets(w: number, h: number) {
    if (w === this.blurW && h === this.blurH) return;
    const gl = this.gl;
    for (let i = 0; i < 2; i += 1) {
      gl.bindTexture(gl.TEXTURE_2D, this.blurTex[i]);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        w,
        h,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo[i]);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this.blurTex[i],
        0,
      );
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.blurW = w;
    this.blurH = h;
  }

  /** Two-pass separable blur of the current source texture into blurTex[1]. */
  private renderFrost(blurPx: number) {
    const gl = this.gl;
    // Sample the frosted contribution at half resolution while keeping the
    // untouched source at full resolution for the blit and sharp contribution.
    this.ensureBlurTargets(Math.ceil(this.srcW / 2), Math.ceil(this.srcH / 2));
    gl.useProgram(this.blur);
    gl.viewport(0, 0, this.blurW, this.blurH);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(this.uBlur.src, 0);
    // Horizontal: src -> blurTex[0].
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo[0]);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.uniform2f(this.uBlur.step, blurPx / this.srcW, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    // Vertical: blurTex[0] -> blurTex[1].
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo[1]);
    gl.bindTexture(gl.TEXTURE_2D, this.blurTex[0]);
    gl.uniform2f(this.uBlur.step, 0, blurPx / this.srcH);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** Upload the displacement-map image (call only when the lens SHAPE changes). */
  setDisplacementMap(img: TexImageSource): void {
    if (this.disposed) return;
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.dispTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  }

  /** Texture for a per-lens displacement map, uploaded once and cached by the
   *  image identity (a lens of a different shape supplies its own map). */
  private dispTexFor(img: TexImageSource): WebGLTexture {
    const gl = this.gl;
    let tex = this.dispCache.get(img);
    if (!tex) {
      tex = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      this.dispCache.set(img, tex);
    }
    return tex;
  }

  /** Free a per-lens map texture (its shape is no longer used) so the cache
   *  can't grow unbounded as a responsive lens re-keys. */
  releaseDispMap(img: TexImageSource): void {
    const tex = this.dispCache.get(img);
    if (tex) {
      this.gl.deleteTexture(tex);
      this.dispCache.delete(img);
    }
  }

  /** Size the drawing buffer (CSS px × dpr). */
  resize(w: number, h: number): void {
    const c = this.gl.canvas as HTMLCanvasElement;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
  }

  private uploadSource(src: TexImageSource, w: number, h: number) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    if (w !== this.srcW || h !== this.srcH) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      this.srcW = w;
      this.srcH = h;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
    }
  }

  /** Draw the lenses. A viewport can position a full scene inside a smaller
   *  output canvas, using WebGL's bottom-left pixel coordinates. */
  render(
    source: TexImageSource,
    srcW: number,
    srcH: number,
    lenses: GlassLensDescriptor[],
    sourceChanged = true,
    viewport?: { x: number; y: number; width: number; height: number },
  ): void {
    if (this.disposed || srcW === 0 || srcH === 0) return;
    const gl = this.gl;
    if (
      sourceChanged ||
      source !== this.source ||
      srcW !== this.srcW ||
      srcH !== this.srcH
    ) {
      gl.activeTexture(gl.TEXTURE0);
      this.uploadSource(source, srcW, srcH);
      this.source = source;
      this.frostRadius = -1;
    }

    const output = gl.canvas;
    const cw = viewport?.width ?? output.width;
    const ch = viewport?.height ?? output.height;
    const vx = viewport?.x ?? 0;
    const vy = viewport?.y ?? 0;
    const visible: Array<{
      lens: GlassLensDescriptor;
      x: number;
      y: number;
      w: number;
      h: number;
    }> = [];
    let maxBlur = 0;
    for (const lens of lenses) {
      if ((lens.opacity ?? 1) <= 0 || lens.sizeX <= 0 || lens.sizeY <= 0)
        continue;
      // Include the one-device-pixel shader feather. WebGL scissor coordinates
      // use the same bottom-left origin as the lens descriptor.
      const x = Math.max(0, vx + Math.floor(lens.originX * cw - 1));
      const y = Math.max(0, vy + Math.floor(lens.originY * ch - 1));
      const right = Math.min(
        output.width,
        vx + Math.ceil((lens.originX + lens.sizeX) * cw + 1),
      );
      const top = Math.min(output.height, vy + Math.ceil((lens.originY + lens.sizeY) * ch + 1));
      if (right <= x || top <= y) continue;
      visible.push({ lens, x, y, w: right - x, h: top - y });
      maxBlur = Math.max(maxBlur, lens.blur);
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.BLEND);

    // Frost pre-pass: blur the source once (at the strongest lens's blur) into the
    // ping-pong target; the lens shader mixes it in for the frosted look.
    if (maxBlur > 0 && maxBlur !== this.frostRadius) {
      this.renderFrost(maxBlur);
      this.frostRadius = maxBlur;
    }

    gl.viewport(vx, vy, cw, ch);

    // A lens overlay lets the live DOM serve as the backdrop outside the glass.
    if (this.lensOnly) {
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else {
      gl.useProgram(this.blit);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
      gl.uniform1i(this.uBlitSrc, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    if (visible.length === 0) return;

    // Pass 1..N — one lens each, refracting the source (discard outside).
    gl.useProgram(this.lens);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.uniform1i(this.uLens.src, 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.dispTex);
    gl.uniform1i(this.uLens.disp, 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, maxBlur > 0 ? this.blurTex[1] : this.srcTex);
    gl.uniform1i(this.uLens.blur, 2);
    gl.uniform2f(this.uLens.pixel, 1 / cw, 1 / ch);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
    );
    gl.enable(gl.SCISSOR_TEST);
    for (const { lens: d, x, y, w, h } of visible) {
      const opacity = d.opacity ?? 1;
      gl.scissor(x, y, w, h);
      // Per-lens displacement map (a differently-shaped lens needs its own, or it
      // refracts as a stretched ellipse); falls back to the shared dispTex.
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(
        gl.TEXTURE_2D,
        d.dispMap ? this.dispTexFor(d.dispMap) : this.dispTex,
      );
      gl.uniform2f(this.uLens.origin, d.originX, d.originY);
      gl.uniform2f(this.uLens.size, d.sizeX, d.sizeY);
      gl.uniform2f(this.uLens.scale, d.scaleX, d.scaleY);
      // Lens box + corner radius in device px for the aspect-correct SDF.
      gl.uniform2f(this.uLens.lenspx, d.sizeX * cw, d.sizeY * ch);
      gl.uniform1f(this.uLens.radiuspx, (d.cornerRadius ?? 0) * cw);
      const angle = ((d.sheenAngle ?? 45) * Math.PI) / 180;
      gl.uniform2f(this.uLens.light, -Math.cos(angle), Math.sin(angle));
      gl.uniform1f(this.uLens.dispersion, d.dispersion);
      gl.uniform1f(this.uLens.specular, d.specular);
      // Frost mix ramps to full like the DOM feGaussianBlur (the blur radius
      // already scales with d.blur via renderFrost's step), so a given Frost
      // value reads the same on both paths.
      gl.uniform1f(this.uLens.frost, d.blur > 0 ? Math.min(1, d.blur / 8) : 0);
      gl.uniform1f(this.uLens.opacity, opacity);
      gl.uniform1f(this.uLens.brightness, d.brightness ?? 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    gl.deleteProgram(this.blit);
    gl.deleteProgram(this.lens);
    gl.deleteProgram(this.blur);
    gl.deleteTexture(this.srcTex);
    gl.deleteTexture(this.dispTex);
    this.dispCache.forEach((t) => gl.deleteTexture(t));
    this.dispCache.clear();
    gl.deleteTexture(this.blurTex[0]);
    gl.deleteTexture(this.blurTex[1]);
    gl.deleteFramebuffer(this.fbo[0]);
    gl.deleteFramebuffer(this.fbo[1]);
    gl.deleteBuffer(this.quad);
    const lose = gl.getExtension("WEBGL_lose_context");
    lose?.loseContext();
  }
}
