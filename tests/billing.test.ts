import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { billOps, cleanPositions, DEFAULT_POSITIONS, MAX_SPACING, itemsFromRows, itemsThatFit, jpegToPdf, printDate } from "../src/shared/billing";
import { BillingError, BillingService, fontType, imageSize } from "../src/server/billing/service";
import { readFileSync } from "node:fs";
import { writeXlsx } from "../src/server/invoices/sheet";
import { MemoryStore } from "../src/server/store/memory";

/** A tiny valid PNG of the given size (white, grayscale). */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(t));
    return Buffer.concat([len, t, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.alloc((width + 1) * height, 0xff);
  for (let y = 0; y < height; y++) raw[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("billing: positions are clamped and fall back to defaults", () => {
  assert.deepEqual(cleanPositions(null), DEFAULT_POSITIONS);
  const p = cleanPositions({ name: { x: 2, y: -1, size: 0.5 }, items: { lineGap: "x", numbered: false }, color: "#ABCDEF", font: "serif" });
  assert.deepEqual(p.name, { x: 1, y: 0, size: 0.08 });
  assert.equal(p.items.lineGap, DEFAULT_POSITIONS.items.lineGap);
  assert.equal(p.items.numbered, false);
  assert.equal(p.color, "#abcdef");
  assert.equal(p.font, "serif");
  assert.equal(cleanPositions({ color: "red; x" }).color, DEFAULT_POSITIONS.color);
});

test("billing: items come from the Item column (or the first one), with an optional Schedule", () => {
  const withHeader = itemsFromRows([["S.No", "Item", "Schedule"], ["1", "Masala Dosa", "1-0-1"], ["2", " masala  dosa ", ""], ["3", "Tea", ""], ["4", "", "0-0"]]);
  assert.deepEqual(withHeader.items, [{ name: "Masala Dosa", dose: "1-0-1" }, { name: "Tea", dose: "" }]);
  const plain = itemsFromRows([["Idli"], ["Vada"]]);
  assert.deepEqual(plain.items.map(i => i.name), ["Idli", "Vada"]);
  assert.match(itemsFromRows([]).warnings[0], /No items/u);
});

test("billing: bill text positions, numbering and the schedule line under each item", () => {
  const p = cleanPositions(null);
  const ops = billOps(p, { name: " Ravi ", age: "34", sex: "", date: "2026-12-14", lines: [{ name: "Tea", dose: "1-0-1" }, { name: "", dose: "" }, { name: "Idli", dose: "" }] });
  assert.deepEqual(ops.map(o => [o.field, o.text]), [["name", "Ravi"], ["age", "34"], ["date", "14-12-2026"], ["item", "1. Tea"], ["dose", "1-0-1"], ["item", "2. Idli"]]);
  const [tea, dose, idli] = ops.slice(3);
  assert.equal(tea.y, p.items.y);
  assert.ok(dose.y > tea.y && dose.y < idli.y, "the schedule sits between its item and the next one");
  assert.ok(dose.x > tea.x, "the schedule is indented past the number");
  assert.equal(idli.y, p.items.y + p.items.lineGap);
  assert.equal(printDate("14/12/2026"), "14/12/2026");
  assert.ok(itemsThatFit(p) >= 10);
});

test("billing: the PDF wraps the JPEG in a valid one-page document", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  const pdf = Buffer.from(jpegToPdf(jpeg, 2480, 3508));
  const text = pdf.toString("latin1");
  assert.ok(text.startsWith("%PDF-1.4"));
  assert.match(text, /\/Width 2480 \/Height 3508 .*\/Length 7 >>/u);
  assert.match(text, /\/MediaBox \[0 0 595\.28 842\.0?\d*\]/u);
  const xrefAt = Number(/startxref\n(\d+)/u.exec(text)![1]);
  assert.equal(text.slice(xrefAt, xrefAt + 4), "xref");
  // Every xref offset points at its object.
  const offsets = [...text.slice(xrefAt).matchAll(/^(\d{10}) 00000 n /gmu)].map(m => Number(m[1]));
  offsets.forEach((o, i) => assert.equal(text.slice(o, o + `${i + 1} 0 obj`.length), `${i + 1} 0 obj`));
  assert.ok(pdf.includes(Buffer.from(jpeg)));
});

test("billing: image sizes of PNG and JPEG", () => {
  assert.deepEqual(imageSize(png(640, 900)), { mime: "image/png", width: 640, height: 900 });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x03, 0x84, 0x02, 0x80, 3, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(jpeg), { mime: "image/jpeg", width: 640, height: 900 });
  assert.equal(imageSize(Buffer.from("%PDF-1.4 hello")), null);
});

test("billing: layout, positions and items are saved, replaced and removed", async () => {
  const svc = new BillingService(new MemoryStore());
  const empty = await svc.setup();
  assert.equal(empty.layout, null);
  assert.deepEqual(empty.positions, DEFAULT_POSITIONS);

  await assert.rejects(svc.saveLayout("x.pdf", Buffer.from("%PDF").toString("base64")), BillingError);
  await assert.rejects(svc.saveLayout("tiny.png", png(50, 50).toString("base64")), /too small/u);
  const s1 = await svc.saveLayout("slip.png", `data:image/png;base64,${png(800, 1130).toString("base64")}`);
  assert.deepEqual([s1.layout?.fileName, s1.layout?.width, s1.layout?.height], ["slip.png", 800, 1130]);

  const moved = await svc.savePositions({ ...DEFAULT_POSITIONS, name: { x: 0.2, y: 0.3, size: 0.02 } });
  assert.deepEqual(moved.name, { x: 0.2, y: 0.3, size: 0.02 });
  // A new layout keeps the saved positions.
  const s2 = await svc.saveLayout("hotel.png", png(1000, 1400).toString("base64"));
  assert.equal(s2.layout?.fileName, "hotel.png");
  assert.deepEqual(s2.positions.name, { x: 0.2, y: 0.3, size: 0.02 });
  assert.equal((await svc.layoutImage())?.mime, "image/png");
  assert.equal((await svc.removeLayout()).layout, null);
  assert.deepEqual((await svc.setup()).positions.name, { x: 0.2, y: 0.3, size: 0.02 });

  const xlsx = await writeXlsx("Items", [["Item", "Schedule"], ["Veg Meals", "0-1-0"], ["Tea", ""]], [20, 10]);
  const r = await svc.importItems("menu.xlsx", xlsx.toString("base64"));
  assert.equal(r.count, 2);
  let s = await svc.setup();
  assert.equal(s.itemsFile, "menu.xlsx");
  assert.deepEqual(s.items, [{ name: "Veg Meals", dose: "0-1-0" }, { name: "Tea", dose: "" }]);
  await assert.rejects(svc.importItems("bad.xls", "AAAA"), /\.xls/u);
  await svc.importItems("list.csv", Buffer.from("Idli\nVada\n").toString("base64"));
  s = await svc.setup();
  assert.deepEqual(s.items.map(i => i.name), ["Idli", "Vada"]);
  await svc.clearItems();
  s = await svc.setup();
  assert.equal(s.itemsFile, null);
  assert.deepEqual(s.items, []);
  assert.ok((await svc.sampleItems()).length > 100);
});

test("billing: fonts — Vinayfont and Custom are kept, the old Blue moves to #1b3f8b", () => {
  assert.equal(cleanPositions({ font: "vinay" }).font, "vinay");
  assert.equal(cleanPositions({ font: "custom" }).font, "custom");
  assert.equal(cleanPositions({ font: "comic" }).font, "sans");
  assert.equal(cleanPositions({ color: "#1A3D9E" }).color, "#1b3f8b");
  assert.equal(DEFAULT_POSITIONS.color, "#1b3f8b");
  assert.equal(fontType(readFileSync("public/fonts/Vinayfont-Regular.ttf")), "font/ttf");
  assert.equal(fontType(Buffer.from("OTTO\0\0\0\0\0\0\0\0")), "font/otf");
  assert.equal(fontType(Buffer.from("not a font at all")), null);
});

test("billing: the custom font is saved, replaced and removed (Custom falls back to Sans)", async () => {
  const svc = new BillingService(new MemoryStore());
  const ttf = readFileSync("public/fonts/Vinayfont-Regular.ttf");
  assert.equal((await svc.setup()).font, null);
  await assert.rejects(svc.saveFont("x.ttf", Buffer.from("hello world, not a font").toString("base64")), BillingError);
  const s = await svc.saveFont("Mine.ttf", `data:font/ttf;base64,${ttf.toString("base64")}`);
  assert.equal(s.font?.fileName, "Mine.ttf");
  assert.equal(s.positions.font, "custom", "an uploaded font becomes the saved font");
  assert.deepEqual((await svc.fontFile())?.data, ttf);
  await svc.savePositions({ ...(await svc.positions()), font: "custom" });
  const after = await svc.removeFont();
  assert.equal(after.font, null);
  assert.equal(after.positions.font, "sans");
  assert.equal(await svc.fontFile(), null);
});

test("billing: letter spacing per font and the overall letter size", () => {
  const p = cleanPositions({ spacing: { vinay: -0.004, sans: 9, custom: "x" }, textScale: 7 });
  assert.equal(p.spacing.vinay, -0.004);
  assert.equal(p.spacing.sans, MAX_SPACING);
  assert.equal(p.spacing.custom, 0);
  assert.equal(p.spacing.serif, 0);
  assert.equal(p.textScale, 2);
  assert.equal(cleanPositions({ textScale: 0.1 }).textScale, 0.5);
  assert.equal(cleanPositions(null).textScale, 1);
  const bill = { name: "A", age: "", sex: "", date: "", lines: [{ name: "Tea", dose: "1-0-1" }] };
  const big = billOps({ ...DEFAULT_POSITIONS, textScale: 1.5 }, bill);
  const base = billOps(DEFAULT_POSITIONS, bill);
  for (let i = 0; i < base.length; i++) assert.ok(Math.abs(big[i].size - base[i].size * 1.5) < 1e-12, base[i].field);
});

test("billing: WebP layouts (lossy, lossless and with transparency) are measured and saved", async () => {
  // 321×207 WebP samples made with sharp.
  const samples: Record<string, string> = {
    "VP8": "UklGRrIAAABXRUJQVlA4IKYAAADQEQCdASpBAc8APm02mUmkIyKhICgAgA2JaW7hd2EbQAnsA99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZMQAP7/6NAAAAAAAAAAAAAA",
    "VP8L": "UklGRigAAABXRUJQVlA4TBsAAAAvQIEzAAfQ//73v/8BIUHi//U2Ivqf8Z//nwAA",
    "VP8X": "UklGRuAAAABXRUJQVlA4WAoAAAAQAAAAQAEAzgAAQUxQSBQAAAABB1DAiAgICRL/r7cR0f+M//z/BFZQOCCmAAAA0BEAnQEqQQHPAD5tNplJpCMioSAoAIANiWlu4XdhG0AJ7APfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TkPfbJyHvtk5D32ych77ZOQ99snIe+2TEAD+/+sAAAAAAAAAAAAAAA==",
  };
  for (const [kind, b64] of Object.entries(samples)) {
    assert.deepEqual(imageSize(Buffer.from(b64, "base64")), { mime: "image/webp", width: 321, height: 207 }, kind);
  }
  const svc = new BillingService(new MemoryStore());
  const s = await svc.saveLayout("IMG-WA0001.webp", `data:image/webp;base64,${samples.VP8}`);
  assert.deepEqual([s.layout?.mime, s.layout?.width, s.layout?.height], ["image/webp", 321, 207]);
  await assert.rejects(svc.saveLayout("x.jpg", Buffer.from("RIFF0000WEBPJUNK0000000000000000").toString("base64")), BillingError);
});

test("billing: layouts the browser can't open (AVIF, TIFF, GIF) are converted to an upright JPEG", async () => {
  const sharp = (await import("sharp")).default;
  const page = sharp({ create: { width: 600, height: 400, channels: 3, background: "#ffffff" } });
  const svc = new BillingService(new MemoryStore());
  for (const [name, buf] of [
    ["photo.avif", await page.clone().avif().toBuffer()],
    ["scan.TIFF", await page.clone().tiff().toBuffer()],
    ["image.jpg", await page.clone().gif().toBuffer()], // a GIF with a .jpg name
  ] as const) {
    const s = await svc.saveLayout(name, buf.toString("base64"));
    assert.deepEqual([s.layout?.fileName, s.layout?.mime, s.layout?.width, s.layout?.height], [name, "image/jpeg", 600, 400], name);
  }
  // A sideways phone photo (EXIF orientation 6) is stored upright.
  const sideways = await page.clone().tiff().withMetadata({ orientation: 6 }).toBuffer();
  const up = await svc.saveLayout("phone.tif", sideways.toString("base64"));
  assert.deepEqual([up.layout?.width, up.layout?.height], [400, 600]);
  // Huge photos are scaled to 3508 px on the long side.
  const big = await sharp({ create: { width: 5000, height: 3000, channels: 3, background: "#fff" } }).tiff({ compression: "lzw" }).toBuffer();
  const b = await svc.saveLayout("big.tif", big.toString("base64"));
  assert.deepEqual([b.layout?.width, b.layout?.height], [3508, 2105]);
  // Not an image at all: a clear error, and the saved layout stays.
  await assert.rejects(svc.saveLayout("image.jpg", Buffer.from("this is just text, not a picture").toString("base64")), /not an image the server can read/u);
  assert.equal((await svc.setup()).layout?.fileName, "big.tif");
});

test("billing: HEIF containers are recognized by their brand", async () => {
  const { isHeif } = await import("../src/server/billing/convert");
  const box = (brand: string) => { const b = Buffer.alloc(24); b.writeUInt32BE(24, 0); b.write("ftyp", 4, "latin1"); b.write(brand, 8, "latin1"); b.write("mif1heic", 16, "latin1"); return b; };
  assert.equal(isHeif(box("heic")), true);
  assert.equal(isHeif(box("avif")), true);
  assert.equal(isHeif(Buffer.from("RIFF0000WEBPVP8 ")), false);
});
