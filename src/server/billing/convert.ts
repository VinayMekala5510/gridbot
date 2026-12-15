// Turns any uploaded layout image the browser could not open (HEIC/HEIF, AVIF, TIFF, GIF, SVG, wrong extension…)
// into a standard JPEG on the server.

/** Longest side of a converted layout (A4 at 300 dpi), and the largest photo accepted (100 megapixels). */
const MAX_SIDE = 3508;
const MAX_PIXELS = 100_000_000;

export class ConvertError extends Error {}

/** True when the bytes are an ISO-BMFF HEIF container (iPhone HEIC, HEIF, AVIF). */
export function isHeif(data: Buffer): boolean {
  if (data.length < 16 || data.toString("latin1", 4, 8) !== "ftyp") return false;
  const brands = data.toString("latin1", 8, Math.min(data.length, 8 + data.readUInt32BE(0)));
  return /heic|heix|hevc|hevx|heim|heis|mif1|msf1|avif|avis/u.test(brands);
}

type Sharp = typeof import("sharp").default;
async function loadSharp(): Promise<Sharp> {
  try {
    const mod = (await import("sharp")) as unknown as { default?: Sharp };
    return (mod.default ?? mod) as Sharp;
  } catch {
    throw new ConvertError("Image conversion is not available on this server");
  }
}

/** Upright, at most MAX_SIDE px, white behind transparency, JPEG. */
async function toJpeg(sharp: Sharp, input: Buffer): Promise<Buffer> {
  return sharp(input, { limitInputPixels: MAX_PIXELS, failOn: "error" })
    .rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer();
}

/** iPhone HEIC uses the HEVC codec, which sharp's build cannot decode; heic-convert (libheif in WebAssembly) can. */
async function heicToJpeg(input: Buffer): Promise<Buffer> {
  const mod = (await import("heic-convert")) as unknown as { default?: HeicConvert } & HeicConvert;
  const convert = (mod.default ?? mod) as HeicConvert;
  const out = await convert({ buffer: input, format: "JPEG", quality: 0.95 });
  return Buffer.from(out as ArrayBuffer);
}
type HeicConvert = (opts: { buffer: Buffer; format: "JPEG" | "PNG"; quality?: number }) => Promise<ArrayBuffer | Uint8Array>;

/** Converts any image sharp or heic-convert can read into a JPEG layout, or throws ConvertError. */
export async function convertToJpeg(input: Buffer): Promise<Buffer> {
  const sharp = await loadSharp();
  try {
    return await toJpeg(sharp, input);
  } catch (err) {
    if (/pixel limit/iu.test((err as Error).message)) throw new ConvertError("The photo is too large (over 100 megapixels)");
    if (!isHeif(input)) throw new ConvertError("This file is not an image the server can read");
  }
  let decoded: Buffer;
  try {
    decoded = await heicToJpeg(input);
  } catch {
    throw new ConvertError("Could not read this HEIC/HEIF photo");
  }
  return toJpeg(sharp, decoded);
}
