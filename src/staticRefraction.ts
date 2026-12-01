// Rasterize an unchanged wallpaper with the same SVG filter as the live copy.
// Chromium can then composite the finished pixels when other controls animate.
export async function rasterizeWallpaper(
  source: HTMLDivElement,
  filter: SVGFilterElement,
  width: number,
  height: number,
  dpr: number,
  signal: AbortSignal,
): Promise<Blob | null> {
  const wallpaper = source.firstElementChild;
  if (!(wallpaper instanceof HTMLDivElement) || source.children.length !== 1)
    return null;

  const copy = source.cloneNode(true) as HTMLDivElement;
  const definition = filter.cloneNode(true) as SVGFilterElement;
  const background = copy.firstElementChild as HTMLDivElement;
  const declared = wallpaper.style.background;
  if (
    !declared ||
    /\b(?:var|image-set|cross-fade|paint|element)\(/i.test(declared)
  )
    return null;
  const image = getComputedStyle(wallpaper).backgroundImage;
  const url = /^url\("([^"]*)"\)$/.exec(image)?.[1];
  if (url) {
    if (url.startsWith("data:")) {
      if (!url.startsWith("data:image/jpeg")) return null;
    } else {
      const src = new URL(url, document.baseURI);
      if (src.origin !== location.origin) return null;
      const response = await fetch(src, { signal });
      if (!response.ok) return null;
      const blob = await response.blob();
      // Other image formats can contain animation. Preserve live rendering.
      if (blob.type !== "image/jpeg") return null;
      background.style.backgroundImage = `url("${await asDataUrl(blob)}")`;
    }
  } else if (!url && /\burl\(/i.test(image)) {
    return null;
  }

  for (const element of definition.querySelectorAll("feImage")) {
    const href = element.getAttribute("href");
    if (!href || href.startsWith("data:")) continue;
    if (!href.startsWith("blob:")) return null;
    const response = await fetch(href, { signal });
    if (!response.ok) return null;
    element.setAttribute("href", await asDataUrl(await response.blob()));
  }
  if (signal.aborted) return null;

  const pixelWidth = Math.round(width * dpr);
  const pixelHeight = Math.round(height * dpr);
  copy.style.display = "";
  copy.style.width = `${width}px`;
  copy.style.height = `${height}px`;
  copy.style.clipPath = "";
  copy.style.willChange = "";
  const xml = new XMLSerializer();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelWidth}" height="${pixelHeight}" viewBox="0 0 ${width} ${height}"><defs>${xml.serializeToString(definition)}</defs><foreignObject width="${width}" height="${height}" overflow="visible">${xml.serializeToString(copy)}</foreignObject></svg>`;
  const bitmap = new Image();
  bitmap.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await bitmap.decode();
  if (signal.aborted) return null;

  const canvas = document.createElement("canvas");
  canvas.width = pixelWidth;
  canvas.height = pixelHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0);
  return new Promise((resolve) => canvas.toBlob(resolve));
}

function asDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
