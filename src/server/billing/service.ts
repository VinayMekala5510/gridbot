import { cleanPositions, itemsFromRows } from "../../shared/billing";
import type { BillingItem, BillingPositions, BillingSetup } from "../../shared/billing";
import { readTable, SheetError, writeXlsx } from "../invoices/sheet";
import type { Store } from "../store/types";
import { ConvertError, convertToJpeg } from "./convert";

export class BillingError extends Error {}

const POSITIONS = "billing.positions";
/** Largest layout image (the browser turns PDFs into PNG before upload). */
const MAX_LAYOUT = 15 * 1024 * 1024;
const MAX_FONT = 5 * 1024 * 1024;

/** "font/ttf" or "font/otf" when the bytes start like a TrueType / OpenType font, else null. */
export function fontType(data: Buffer): "font/ttf" | "font/otf" | null {
  if (data.length < 12) return null;
  const tag = data.readUInt32BE(0);
  if (tag === 0x00010000 || data.toString("latin1", 0, 4) === "true") return "font/ttf";
  if (data.toString("latin1", 0, 4) === "OTTO") return "font/otf";
  return null;
}

/** Width and height of a PNG, JPEG or WebP, or null when the bytes are none of these. */
export function imageSize(data: Buffer): { mime: string; width: number; height: number } | null {
  if (data.length > 30 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    const chunk = data.toString("latin1", 12, 16);
    if (chunk === "VP8X") return { mime: "image/webp", width: 1 + data.readUIntLE(24, 3), height: 1 + data.readUIntLE(27, 3) };
    if (chunk === "VP8L") {
      const b = data.readUInt32LE(21);
      return { mime: "image/webp", width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8 ") return { mime: "image/webp", width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff };
    return null;
  }
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString("latin1", 12, 16) === "IHDR") {
    return { mime: "image/png", width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length > 4 && data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) { i++; continue; }
      const marker = data[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      const len = data.readUInt16BE(i + 2);
      // Start-of-frame markers (C0–CF except C4 DHT, C8 JPG, CC DAC) hold the size.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { mime: "image/jpeg", height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

/** "data:...;base64,xxxx" or bare base64 → bytes. */
function decode(data: string): Buffer {
  return Buffer.from(data.replace(/^data:[^,]*,/u, ""), "base64");
}

export class BillingService {
  constructor(private readonly store: Store) {}

  async positions(): Promise<BillingPositions> {
    const raw = await this.store.getSetting(POSITIONS);
    try { return cleanPositions(raw ? JSON.parse(raw) : null); } catch { return cleanPositions(null); }
  }

  async items(): Promise<{ fileName: string | null; items: BillingItem[] }> {
    const f = await this.store.getBillingFile("items");
    if (!f) return { fileName: null, items: [] };
    try { return { fileName: f.fileName, items: JSON.parse(f.data.toString("utf8")) as BillingItem[] }; } catch { return { fileName: f.fileName, items: [] }; }
  }

  async setup(): Promise<BillingSetup> {
    const [layout, positions, items, font] = await Promise.all([
      this.store.getBillingFile("layout"), this.positions(), this.items(), this.store.getBillingFile("font"),
    ]);
    const size = layout ? imageSize(layout.data) : null;
    return {
      layout: layout && size ? { fileName: layout.fileName, mime: size.mime, width: size.width, height: size.height, updatedAt: layout.updatedAt } : null,
      positions, items: items.items, itemsFile: items.fileName,
      font: font ? { fileName: font.fileName, updatedAt: font.updatedAt } : null,
    };
  }

  async layoutImage(): Promise<{ mime: string; data: Buffer } | null> {
    const f = await this.store.getBillingFile("layout");
    return f ? { mime: f.mime, data: f.data } : null;
  }

  /** Saves (replaces) the layout image. Positions are kept, so a new version of the layout starts where the old one was. */
  async saveLayout(fileName: string, data: string): Promise<BillingSetup> {
    let bytes = decode(data);
    if (bytes.length > MAX_LAYOUT) throw new BillingError("The layout image is larger than 15 MB");
    let size = imageSize(bytes);
    if (!size) {
      // Not a PNG/JPEG/WebP (HEIC, AVIF, TIFF, GIF, …): convert it to a JPEG instead of refusing it.
      try { bytes = await convertToJpeg(bytes); } catch (err) {
        if (err instanceof ConvertError) throw new BillingError(`${err.message} — upload a JPG, PNG, WebP, HEIC or PDF`);
        throw err;
      }
      size = imageSize(bytes);
      if (!size) throw new BillingError("Could not convert this image — upload a JPG, PNG, WebP, HEIC or PDF");
    }
    if (size.width < 200 || size.height < 200) throw new BillingError(`The layout image is too small (${size.width}×${size.height} px)`);
    await this.store.saveBillingFile("layout", { fileName: fileName.slice(0, 200) || "layout", mime: size.mime, data: bytes });
    return this.setup();
  }

  async removeLayout(): Promise<BillingSetup> {
    await this.store.saveBillingFile("layout", null);
    return this.setup();
  }

  async fontFile(): Promise<{ mime: string; data: Buffer } | null> {
    const f = await this.store.getBillingFile("font");
    return f ? { mime: f.mime, data: f.data } : null;
  }

  /** Saves (replaces) the custom font — a .ttf or .otf file — and makes it the font bills print in. */
  async saveFont(fileName: string, data: string): Promise<BillingSetup> {
    const bytes = decode(data);
    if (bytes.length > MAX_FONT) throw new BillingError("The font file is larger than 5 MB");
    const mime = fontType(bytes);
    if (!mime) throw new BillingError("Upload the font as a .ttf or .otf file");
    await this.store.saveBillingFile("font", { fileName: fileName.slice(0, 200) || "font", mime, data: bytes });
    await this.savePositions({ ...(await this.positions()), font: "custom" });
    return this.setup();
  }

  /** Removes the custom font; saved positions that used it go back to Sans. */
  async removeFont(): Promise<BillingSetup> {
    await this.store.saveBillingFile("font", null);
    const p = await this.positions();
    if (p.font === "custom") await this.savePositions({ ...p, font: "sans" });
    return this.setup();
  }

  async savePositions(p: unknown): Promise<BillingPositions> {
    const clean = cleanPositions(p);
    await this.store.setSetting(POSITIONS, JSON.stringify(clean));
    return clean;
  }

  /** Replaces the items list with the rows of an Excel / CSV file. */
  async importItems(fileName: string, data: string): Promise<{ count: number; warnings: string[] }> {
    let rows: string[][];
    try { rows = await readTable(fileName, decode(data)); } catch (err) {
      if (err instanceof SheetError) throw new BillingError(err.message);
      throw new BillingError(`Could not read ${fileName}: ${(err as Error).message}`);
    }
    const { items, warnings } = itemsFromRows(rows);
    if (!items.length) throw new BillingError(warnings[0] ?? "No items found");
    await this.store.saveBillingFile("items", { fileName: fileName.slice(0, 200), mime: "application/json", data: Buffer.from(JSON.stringify(items), "utf8") });
    return { count: items.length, warnings };
  }

  async clearItems(): Promise<void> {
    await this.store.saveBillingFile("items", null);
  }

  sampleItems(): Promise<Buffer> {
    return writeXlsx("Items", [
      ["Item", "Schedule"],
      ["Idli (2 pcs)", "1-0-0"], ["Masala Dosa", "1-0-1"], ["Veg Meals", "0-1-0"], ["Curd Rice", "0-0-1"],
      ["Tea", "1-1-1"], ["Fresh Lime Soda", "0-"], ["Mineral Water 1L", "-0"],
    ], [28, 12]);
  }
}
