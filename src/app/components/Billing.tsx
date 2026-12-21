"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import {
  BILLING_FIELDS, BILLING_FONTS, DEFAULT_POSITIONS, MAX_SPACING, SPACING_PX, TEXT_SCALE, INK_COLORS, SCHEDULES, VINAYFONT_URL, billOps, itemsThatFit, jpegToPdf,
} from "@/shared/billing";
import type { BillDraft, BillingField, BillingFont, BillingItem, BillingPositions, BillingSetup, DrawOp } from "@/shared/billing";
import { api } from "../lib/client";
import { Card, Field } from "./ui";
import { confirmAction } from "./Confirm";

type Notify = (kind: "ok" | "error", text: string) => void;
/** A spot that can be dragged in the position editor. */
type SpotKey = BillingField | "items";

const MAX_UPLOAD = 18 * 1024 * 1024;
/** Downloads are drawn at least this wide (A4 at 300 dpi), at most 3× the layout. */
const OUTPUT_WIDTH = 2480;
/** How far text sits above its dotted line, as a share of the font size. */
const LIFT = 0.2;
const SANS = "Arial, Helvetica, sans-serif";
const SERIF = "Georgia, \"Times New Roman\", serif";
const MAX_FONT_UPLOAD = 5 * 1024 * 1024;
/** How the canvas draws text: a CSS font stack, and whether to use bold weights (not for single-weight font files). */
interface Face { stack: string; weights: boolean; scale: number; drop: number }
const PLAIN = { scale: 1, drop: 0 };

/**
 * Font files (Calligraphr exports especially) draw letters at very different heights, often floating above the
 * baseline. This measures the capital H: scale makes it as tall as in Sans, drop (a share of the font size) moves
 * its bottom back onto the baseline.
 */
function fontFit(family: string): { scale: number; drop: number } {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return PLAIN;
  const box = (stack: string) => {
    ctx.font = `400 100px ${stack}`;
    const m = ctx.measureText("H");
    return { top: m.actualBoundingBoxAscent, bottom: -m.actualBoundingBoxDescent };
  };
  const mine = box(`"${family}", ${SANS}`);
  const ref = box(SANS);
  const ink = mine.top - mine.bottom;
  if (!(ink > 1) || !(ref.top - ref.bottom > 1)) return PLAIN;
  const scale = Math.min(5, Math.max(0.4, (ref.top - ref.bottom) / ink));
  return { scale, drop: Math.min(0.5, Math.max(-0.5, mine.bottom / 100)) };
}

/** A font file to load before drawing (Vinayfont or the uploaded custom font), or null for the system fonts. */
function fontSource(font: BillingFont, setup: BillingSetup | null): { family: string; url: string } | null {
  if (font === "vinay") return { family: "Vinayfont", url: VINAYFONT_URL };
  if (font === "custom" && setup?.font) return { family: `BillingCustom${setup.font.updatedAt}`, url: `/api/billing/font?v=${setup.font.updatedAt}` };
  return null;
}

const fontLoads = new Map<string, Promise<void>>();
/** Loads a font file once and registers it with the page, so canvas text can use it. */
function loadFont(family: string, url: string): Promise<void> {
  let p = fontLoads.get(url);
  if (!p) {
    p = new FontFace(family, `url(${url})`).load().then(face => { document.fonts.add(face); });
    p.catch(() => fontLoads.delete(url));
    fontLoads.set(url, p);
  }
  return p;
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const emptyLine = (): BillingItem => ({ name: "", dose: "" });
const newDraft = (): BillDraft => ({ name: "", age: "", sex: "", date: today(), lines: [emptyLine()] });
/** Shown in the position editor for fields that are still empty. */
const SAMPLE: BillDraft = {
  name: "Sample Name", age: "34", sex: "M", date: today(),
  lines: [{ name: "First item", dose: "1-0-1" }, { name: "Second item", dose: "0-0-1" }, { name: "Third item", dose: "0-" }],
};

function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/** Layout file picker: images of any kind plus PDF (extensions listed for pickers that ignore MIME types). */
const LAYOUT_ACCEPT = "image/*,.jpg,.jpeg,.jfif,.png,.webp,.heic,.heif,.avif,.tif,.tiff,.gif,application/pdf,.pdf";
/** Longest side a layout photo is stored at (A4 at 300 dpi); bigger photos are scaled down. */
const MAX_LAYOUT_SIDE = 3508;

async function startsWith(file: File, text: string): Promise<boolean> {
  const head = new Uint8Array(await file.slice(0, text.length).arrayBuffer());
  return [...text].every((c, i) => head[i] === c.charCodeAt(0));
}

/**
 * Decodes any image the browser can open — whatever its extension or MIME type says — and re-encodes it for upload:
 * the phone's rotation is applied, very large photos are scaled down, PNG and WebP become PNG, everything else JPEG.
 */
async function imageForUpload(file: File): Promise<string> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    // The browser can't open it (iPhone HEIC, AVIF, TIFF, …): send the file as it is; the server converts it to JPEG.
    return readFile(file);
  }
  try {
    const scale = Math.min(1, MAX_LAYOUT_SIDE / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bmp.width * scale));
    canvas.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser cannot prepare the image");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const lossless = /png|webp/iu.test(file.type) || /\.(png|webp)$/iu.test(file.name);
    const png = lossless ? canvas.toDataURL("image/png") : "";
    // A PNG over ~14 MB would pass the server's 15 MB limit only barely; JPEG keeps it well under.
    return png && png.length * 0.75 < 14 * 1024 * 1024 ? png : canvas.toDataURL("image/jpeg", 0.92);
  } finally {
    bmp.close();
  }
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not load the layout image"));
    img.src = src;
  });
}

/** Draws the layout and the printed text onto a canvas `scale` times the layout's size. */
function drawBill(canvas: HTMLCanvasElement, img: HTMLImageElement, pos: BillingPositions, ops: DrawOp[], scale: number, face: Face) {
  const W = Math.round(img.naturalWidth * scale);
  const H = Math.round(img.naturalHeight * scale);
  if (canvas.width !== W) canvas.width = W;
  if (canvas.height !== H) canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, W, H);
  ctx.fillStyle = pos.color;
  ctx.textBaseline = "alphabetic";
  const gap = (pos.spacing[pos.font] ?? 0) * W;
  // Browsers without canvas letterSpacing get the text drawn one letter at a time.
  const native = typeof (ctx as { letterSpacing?: unknown }).letterSpacing === "string";
  for (const op of ops) {
    const weight = face.weights ? (op.field === "dose" ? 500 : 600) : 400;
    const px = Math.max(1, op.size * W * face.scale);
    ctx.font = `${weight} ${px}px ${face.stack}`;
    // The spot is the dotted line; the text sits just above it.
    const x = op.x * W;
    const y = op.y * H - op.size * W * LIFT + px * face.drop;
    if (!gap) { if (native) ctx.letterSpacing = "0px"; ctx.fillText(op.text, x, y); continue; }
    if (native) { ctx.letterSpacing = `${gap}px`; ctx.fillText(op.text, x, y); continue; }
    let at = x;
    for (const ch of op.text) { ctx.fillText(ch, at, y); at += ctx.measureText(ch).width + gap; }
  }
  if (native) ctx.letterSpacing = "0px";
}

const safeName = (s: string) => s.trim().replace(/[^A-Za-z0-9_-]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 40) || "bill";

function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function Billing({ notify }: { notify: Notify }) {
  const [setup, setSetup] = useState<BillingSetup | null>(null);
  const [pos, setPos] = useState<BillingPositions>(DEFAULT_POSITIONS);
  const [draft, setDraft] = useState<BillDraft>(newDraft);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  const [adjust, setAdjust] = useState(false);
  const [selected, setSelected] = useState<SpotKey>("name");
  const [busy, setBusy] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<BillingSetup>("/api/billing/setup");
      setSetup(s);
      setPos(s.positions);
    } catch (err) { notify("error", (err as Error).message); }
  }, [notify]);
  useEffect(() => { void load(); }, [load]);

  const layoutKey = setup?.layout ? setup.layout.updatedAt : null;
  useEffect(() => {
    if (layoutKey === null) { setImg(null); return; }
    let live = true;
    loadImage(`/api/billing/layout?v=${layoutKey}`).then(i => { if (live) setImg(i); }, err => notify("error", (err as Error).message));
    return () => { live = false; };
  }, [layoutKey, notify]);

  /** In the position editor empty fields show sample text, so every spot can be lined up. */
  const shown = useMemo<BillDraft>(() => {
    if (!adjust) return draft;
    const hasLines = draft.lines.some(l => l.name.trim() || l.dose.trim());
    return {
      name: draft.name || SAMPLE.name, age: draft.age || SAMPLE.age, sex: draft.sex || SAMPLE.sex, date: draft.date || SAMPLE.date,
      lines: hasLines ? draft.lines : SAMPLE.lines,
    };
  }, [adjust, draft]);
  const ops = useMemo(() => billOps(pos, shown), [pos, shown]);

  // Font files load before the canvas uses them; until then the preview shows only the layout (never Sans instead).
  const source = fontSource(pos.font, setup);
  const [readyFamily, setReadyFamily] = useState<string | null>(null);
  const [fontFailed, setFontFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!source) return;
    let live = true;
    loadFont(source.family, source.url).then(
      () => { if (live) { setReadyFamily(source.family); setFontFailed(null); } },
      () => { if (live) setFontFailed(source.family); if (live) notify("error", `Could not load the font ${source.family === "Vinayfont" ? "Vinayfont" : setup?.font?.fileName ?? ""}`); },
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source?.family, source?.url, notify]);
  const faceFor = (family: string | null): Face =>
    family ? { stack: `"${family}", ${SANS}`, weights: false, ...fontFit(family) } : { stack: pos.font === "serif" ? SERIF : SANS, weights: true, ...PLAIN };
  const fontWaiting = !!source && readyFamily !== source.family;
  const face = faceFor(source && !fontWaiting ? source.family : null);

  useEffect(() => {
    if (!img || !canvasRef.current) return;
    const id = requestAnimationFrame(() => { if (canvasRef.current) drawBill(canvasRef.current, img, pos, fontWaiting ? [] : ops, 1, face); });
    return () => cancelAnimationFrame(id);
  }, [img, pos, ops, fontWaiting, face.stack, face.weights, face.scale, face.drop]); // eslint-disable-line react-hooks/exhaustive-deps

  const saved = setup?.positions;
  const dirty = !!saved && JSON.stringify(saved) !== JSON.stringify(pos);
  const filledLines = draft.lines.filter(l => l.name.trim() || l.dose.trim()).length;
  const fit = itemsThatFit(pos);

  // ---------- uploads ----------
  async function uploadLayout(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_UPLOAD) return notify("error", "The layout file is larger than 18 MB");
    setBusy("layout");
    try {
      const isPdf = file.type === "application/pdf" || /\.pdf$/iu.test(file.name) || await startsWith(file, "%PDF");
      let data: string;
      if (isPdf) {
        const { pdfToPng } = await import("../lib/pdfToImage");
        data = await pdfToPng(file);
      } else {
        // Any photo the browser can open (JPG/JPEG/PNG/WebP, any extension case, phone and WhatsApp images).
        data = await imageForUpload(file);
      }
      const s = await api<BillingSetup>("/api/billing/layout", "POST", { fileName: file.name, data });
      setSetup(s);
      setAdjust(true);
      notify("ok", `Layout saved (${s.layout?.width}×${s.layout?.height} px). Drag the fields onto the dotted lines, then click Save positions.`);
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  async function removeLayout() {
    if (!await confirmAction("Remove this layout? The saved field positions are kept for the next layout you upload.")) return;
    setBusy("layout");
    try {
      setSetup(await api<BillingSetup>("/api/billing/layout", "DELETE"));
      setAdjust(false);
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  async function uploadItems(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_UPLOAD) return notify("error", "The file is larger than 18 MB");
    setBusy("items");
    try {
      const r = await api<{ count: number; warnings: string[] }>("/api/billing/items", "POST", { fileName: file.name, data: await readFile(file) });
      await load();
      notify("ok", `${r.count} item${r.count === 1 ? "" : "s"} loaded${r.warnings.length ? ` · ${r.warnings.join("; ")}` : ""}`);
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  async function removeItems() {
    if (!await confirmAction("Remove the items list? Items already on this bill stay.")) return;
    setBusy("items");
    try { await api("/api/billing/items", "DELETE"); await load(); } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  async function uploadFont(file: File | undefined) {
    if (!file) return;
    if (!/\.(ttf|otf)$/iu.test(file.name)) return notify("error", "Upload the font as a .ttf or .otf file");
    if (file.size > MAX_FONT_UPLOAD) return notify("error", "The font file is larger than 5 MB");
    setBusy("font");
    try {
      const s = await api<BillingSetup>("/api/billing/font", "POST", { fileName: file.name, data: await readFile(file) });
      setSetup(s);
      setPos(p => ({ ...p, font: "custom" }));
      notify("ok", `Font ${file.name} saved — bills now print in it.`);
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  async function removeFont() {
    if (!await confirmAction("Remove the custom font? Bills that used it switch to Sans.")) return;
    setBusy("font");
    try {
      const s = await api<BillingSetup>("/api/billing/font", "DELETE");
      setSetup(s);
      // An unsaved Custom choice goes back to the saved font (Sans if that was Custom too).
      setPos(p => (p.font === "custom" ? { ...p, font: s.positions.font } : p));
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  // ---------- letter size (saved on its own, a moment after the last change) ----------
  const sizeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setupRef = useRef(setup);
  useEffect(() => { setupRef.current = setup; }, [setup]);
  function setTextScale(v: number) {
    const k = Math.round(Math.min(TEXT_SCALE.max, Math.max(TEXT_SCALE.min, v)) * 100) / 100;
    setPos(p => ({ ...p, textScale: k }));
    if (sizeTimer.current) clearTimeout(sizeTimer.current);
    sizeTimer.current = setTimeout(() => {
      // Only the letter size is saved here; other unsaved changes still wait for Save positions.
      const savedNow = setupRef.current?.positions;
      if (!savedNow) return;
      api<{ positions: BillingPositions }>("/api/billing/positions", "POST", { positions: { ...savedNow, textScale: k } })
        .then(r => setSetup(cur => (cur ? { ...cur, positions: r.positions } : cur)), err => notify("error", (err as Error).message));
    }, 600);
  }
  useEffect(() => () => { if (sizeTimer.current) clearTimeout(sizeTimer.current); }, []);

  async function savePositions() {
    setBusy("positions");
    try {
      const r = await api<{ positions: BillingPositions }>("/api/billing/positions", "POST", { positions: pos });
      setPos(r.positions);
      setSetup(s => (s ? { ...s, positions: r.positions } : s));
      notify("ok", "Positions saved");
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  // ---------- position editor ----------
  const spotOf = (k: SpotKey) => pos[k];
  function moveSpot(k: SpotKey, x: number, y: number) {
    const cx = Math.min(1, Math.max(0, x));
    const cy = Math.min(1, Math.max(0, y));
    setPos(p => ({ ...p, [k]: { ...p[k], x: Math.round(cx * 10000) / 10000, y: Math.round(cy * 10000) / 10000 } }));
  }
  function setSize(k: SpotKey, size: number) {
    setPos(p => ({ ...p, [k]: { ...p[k], size } }));
  }

  function startDrag(k: SpotKey, e: ReactPointerEvent<HTMLButtonElement>) {
    const stage = stageRef.current;
    if (!stage) return;
    e.preventDefault();
    setSelected(k);
    const rect = stage.getBoundingClientRect();
    const start = spotOf(k);
    const sx = e.clientX;
    const sy = e.clientY;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => moveSpot(k, start.x + (ev.clientX - sx) / rect.width, start.y + (ev.clientY - sy) / rect.height);
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  }

  function nudge(k: SpotKey, key: string, fine: boolean) {
    const step = fine ? 0.0005 : 0.002;
    const s = spotOf(k);
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[key];
    if (d) moveSpot(k, s.x + d[0], s.y + d[1]);
    return !!d;
  }

  // ---------- bill lines ----------
  const itemNames = useMemo(() => new Map((setup?.items ?? []).map(i => [i.name.toLowerCase(), i])), [setup?.items]);
  function setLine(i: number, patch: Partial<BillingItem>) {
    setDraft(d => {
      const lines = d.lines.map((l, j) => {
        if (j !== i) return l;
        const next = { ...l, ...patch };
        // Picking a listed item fills its schedule from the Excel when the schedule is still empty.
        if (patch.name !== undefined && !l.dose) {
          const known = itemNames.get(patch.name.trim().toLowerCase());
          if (known?.dose) next.dose = known.dose;
        }
        return next;
      });
      return { ...d, lines };
    });
  }
  const addLine = () => setDraft(d => ({ ...d, lines: [...d.lines, emptyLine()] }));
  const removeLine = (i: number) => setDraft(d => ({ ...d, lines: d.lines.length > 1 ? d.lines.filter((_, j) => j !== i) : [emptyLine()] }));
  const moveLine = (i: number, by: number) => setDraft(d => {
    const j = i + by;
    if (j < 0 || j >= d.lines.length) return d;
    const lines = [...d.lines];
    [lines[i], lines[j]] = [lines[j], lines[i]];
    return { ...d, lines };
  });

  // ---------- downloads ----------
  async function renderOutput(): Promise<HTMLCanvasElement> {
    if (!img) throw new Error("Upload a layout first");
    const canvas = document.createElement("canvas");
    const scale = Math.min(3, Math.max(1, OUTPUT_WIDTH / img.naturalWidth));
    // Downloads always wait for the chosen font file.
    if (source) {
      try { await loadFont(source.family, source.url); } catch { throw new Error("The font could not be loaded — reload the page and try again"); }
    }
    drawBill(canvas, img, pos, billOps(pos, draft), scale, faceFor(source?.family ?? null));
    return canvas;
  }
  const fileBase = () => `bill-${safeName(draft.name)}-${draft.date || today()}`;

  async function downloadPng() {
    setBusy("png");
    try {
      const canvas = await renderOutput();
      const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, "image/png"));
      if (!blob) throw new Error("Could not create the PNG");
      saveBlob(blob, `${fileBase()}.png`);
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  async function downloadPdf() {
    setBusy("pdf");
    try {
      const canvas = await renderOutput();
      const blob = await new Promise<Blob | null>(r => canvas.toBlob(r, "image/jpeg", 0.95));
      if (!blob) throw new Error("Could not create the PDF");
      const pdf = jpegToPdf(new Uint8Array(await blob.arrayBuffer()), canvas.width, canvas.height);
      saveBlob(new Blob([pdf as BlobPart], { type: "application/pdf" }), `${fileBase()}.pdf`);
    } catch (err) { notify("error", (err as Error).message); } finally { setBusy(null); }
  }

  const sel = spotOf(selected);
  // Letter spacing is stored as a share of the page width and shown in pixels of the layout.
  const layoutW = img?.naturalWidth ?? 1240;
  const spacingPx = Math.round((pos.spacing[pos.font] ?? 0) * layoutW * 2) / 2;
  const setSpacingPx = (v: number) => setPos(p => ({ ...p, spacing: { ...p.spacing, [p.font]: Math.max(-MAX_SPACING, Math.min(MAX_SPACING, v / layoutW)) } }));
  const empty = !draft.name.trim() && !draft.age.trim() && !draft.sex.trim() && !filledLines;

  return (
    <div className="page billing-page">
      <h1 className="page-title">BILLING</h1>

      <div className="billing-setup">
        <Card title="Layout" icon="▧">
          <p className="hint">Your bill / slip design as JPG, PNG, WebP, HEIC or PDF (page 1) — phone, iPhone and WhatsApp photos are converted automatically. Replace it any time — the field positions carry over, so you only fine-tune them.</p>
          {setup?.layout ? (
            <div className="inline wrap">
              <span className="file-chip">
                <span className="file-chip-icon" aria-hidden="true">🖼</span>
                <span className="file-chip-name" title={setup.layout.fileName}>{setup.layout.fileName}</span>
                <span className="file-chip-detail">{setup.layout.width}×{setup.layout.height} px</span>
                <button type="button" className="file-chip-x" title="Remove layout" aria-label="Remove layout" disabled={!!busy} onClick={() => void removeLayout()}>×</button>
              </span>
              <label className={`btn ghost small file-btn${busy ? " disabled" : ""}`}>
                {busy === "layout" ? "Uploading…" : "Replace"}
                <input type="file" accept={LAYOUT_ACCEPT} hidden disabled={!!busy}
                  onChange={e => { void uploadLayout(e.target.files?.[0]); e.target.value = ""; }} />
              </label>
            </div>
          ) : (
            <label className={`btn secondary file-btn${busy ? " disabled" : ""}`}>
              {busy === "layout" ? "Uploading…" : "Upload layout (JPG / PNG / WebP / PDF)"}
              <input type="file" accept={LAYOUT_ACCEPT} hidden disabled={!!busy}
                onChange={e => { void uploadLayout(e.target.files?.[0]); e.target.value = ""; }} />
            </label>
          )}
        </Card>

        <Card title="Items list" icon="☰">
          <p className="hint">Excel or CSV with one item per row: a column headed <b>Item</b> (else the first column) and, optionally, a <b>Schedule</b> column that fills in automatically when you pick the item.</p>
          <div className="inline wrap">
            {setup?.itemsFile ? (
              <span className="file-chip">
                <span className="file-chip-icon" aria-hidden="true">📄</span>
                <span className="file-chip-name" title={setup.itemsFile}>{setup.itemsFile}</span>
                <span className="file-chip-detail">{setup.items.length} items</span>
                <button type="button" className="file-chip-x" title="Remove items list" aria-label="Remove items list" disabled={!!busy} onClick={() => void removeItems()}>×</button>
              </span>
            ) : null}
            <label className={`btn ${setup?.itemsFile ? "ghost small" : "secondary"} file-btn${busy ? " disabled" : ""}`}>
              {busy === "items" ? "Importing…" : setup?.itemsFile ? "Replace" : "Upload Excel / CSV"}
              <input type="file" accept=".xlsx,.csv,.tsv,.txt" hidden disabled={!!busy}
                onChange={e => { void uploadItems(e.target.files?.[0]); e.target.value = ""; }} />
            </label>
            <a className="btn ghost small file-btn" href="/api/billing/sample-items.xlsx">Sample Excel</a>
          </div>
        </Card>

        <Card title="Custom font" icon="Aa">
          <p className="hint">Optional: upload a <b>.ttf</b> or <b>.otf</b> font to print bills in it (pick <b>Custom</b> under Font in the preview, then Save positions to keep it). Replace it any time; Vinayfont is always available too.</p>
          <div className="inline wrap">
            {setup?.font ? (
              <span className="file-chip">
                <span className="file-chip-icon" aria-hidden="true">🔤</span>
                <span className="file-chip-name" title={setup.font.fileName}>{setup.font.fileName}</span>
                <button type="button" className="file-chip-x" title="Remove custom font" aria-label="Remove custom font" disabled={!!busy} onClick={() => void removeFont()}>×</button>
              </span>
            ) : null}
            <label className={`btn ${setup?.font ? "ghost small" : "secondary"} file-btn${busy ? " disabled" : ""}`}>
              {busy === "font" ? "Uploading…" : setup?.font ? "Replace" : "Upload custom font (.TTF / .OTF)"}
              <input type="file" accept=".ttf,.otf,font/ttf,font/otf" hidden disabled={!!busy}
                onChange={e => { void uploadFont(e.target.files?.[0]); e.target.value = ""; }} />
            </label>
          </div>
        </Card>
      </div>

      <div className="billing-work">
        <Card title="Bill details" icon="✎" className="billing-form">
          <div className="billing-fields">
            <Field label="Name"><input value={draft.name} maxLength={80} onChange={e => setDraft(d => ({ ...d, name: e.target.value }))} /></Field>
            <Field label="Age"><input value={draft.age} maxLength={12} onChange={e => setDraft(d => ({ ...d, age: e.target.value }))} /></Field>
            <Field label="Sex">
              <input value={draft.sex} maxLength={12} list="billing-sex" onChange={e => setDraft(d => ({ ...d, sex: e.target.value }))} />
            </Field>
            <Field label="Date"><input type="date" value={draft.date} onChange={e => setDraft(d => ({ ...d, date: e.target.value }))} /></Field>
          </div>
          <datalist id="billing-sex"><option value="M" /><option value="F" /><option value="Male" /><option value="Female" /></datalist>
          <datalist id="billing-items">{(setup?.items ?? []).map(i => <option key={i.name} value={i.name} />)}</datalist>
          <datalist id="billing-schedules">{SCHEDULES.map(s => <option key={s} value={s} />)}</datalist>

          <div className="billing-lines">
            <div className="billing-lines-head"><span>Item</span><span>Schedule (printed under the item)</span></div>
            {draft.lines.map((l, i) => (
              <div className="billing-line" key={i}>
                <span className="billing-line-no">{i + 1}</span>
                <input className="billing-item" value={l.name} list="billing-items" maxLength={120}
                  placeholder={setup?.items.length ? "Type to search the items list…" : "Item name"}
                  aria-label={`Item ${i + 1}`} onChange={e => setLine(i, { name: e.target.value })} />
                <div className="billing-dose">
                  <input value={l.dose} list="billing-schedules" maxLength={20} placeholder="1-0-1" aria-label={`Schedule of item ${i + 1}`}
                    onChange={e => setLine(i, { dose: e.target.value })} />
                  <div className="billing-dose-chips">
                    {SCHEDULES.map(s => (
                      <button type="button" key={s} className={`dose-chip${l.dose === s ? " on" : ""}`} onClick={() => setLine(i, { dose: l.dose === s ? "" : s })}>{s}</button>
                    ))}
                  </div>
                </div>
                <div className="billing-line-tools">
                  <button type="button" className="icon-btn" title="Move up" aria-label={`Move item ${i + 1} up`} disabled={i === 0} onClick={() => moveLine(i, -1)}>↑</button>
                  <button type="button" className="icon-btn" title="Move down" aria-label={`Move item ${i + 1} down`} disabled={i === draft.lines.length - 1} onClick={() => moveLine(i, 1)}>↓</button>
                  <button type="button" className="icon-btn" title="Remove" aria-label={`Remove item ${i + 1}`} onClick={() => removeLine(i)}>×</button>
                </div>
              </div>
            ))}
            <div className="inline wrap">
              <button type="button" className="btn ghost small" onClick={addLine}>+ Add item</button>
              <button type="button" className="btn ghost small" onClick={() => setDraft(newDraft())} disabled={empty}>New bill</button>
              {filledLines > fit && <span className="hint warn">{filledLines} items, but only {fit} fit below the first item — lower the line spacing or move the items up.</span>}
            </div>
          </div>

          <div className="inline wrap billing-downloads">
            <button type="button" className="btn primary" disabled={!img || !!busy} onClick={() => void downloadPng()}>{busy === "png" ? "Preparing…" : "Download PNG"}</button>
            <button type="button" className="btn secondary" disabled={!img || !!busy} onClick={() => void downloadPdf()}>{busy === "pdf" ? "Preparing…" : "Download PDF"}</button>
            {img && <span className="hint">High-res: {Math.round(img.naturalWidth * Math.min(3, Math.max(1, OUTPUT_WIDTH / img.naturalWidth)))} px wide.</span>}
          </div>
        </Card>

        <Card title="Preview" icon="◫" className="billing-preview">
          <div className="inline wrap billing-preview-tools">
            <button type="button" className={`btn small ${adjust ? "primary" : "secondary"}`} disabled={!img} onClick={() => setAdjust(a => !a)}>
              {adjust ? "Done adjusting" : "Adjust positions"}
            </button>
            {dirty && <>
              <button type="button" className="btn small primary" disabled={!!busy} onClick={() => void savePositions()}>{busy === "positions" ? "Saving…" : "Save positions"}</button>
              <button type="button" className="btn small ghost" disabled={!!busy} onClick={() => saved && setPos(saved)}>Undo changes</button>
            </>}
            {adjust && <button type="button" className="btn small ghost" onClick={() => setPos(p => ({ ...DEFAULT_POSITIONS, color: p.color, font: p.font, spacing: p.spacing, textScale: p.textScale }))}>Reset to defaults</button>}
            <label className="billing-opt">Ink
              <select value={pos.color} onChange={e => setPos(p => ({ ...p, color: e.target.value }))}>
                {INK_COLORS.map(c => <option key={c.id} value={c.id}>{c.label}</option>)}
              </select>
            </label>
            <label className="billing-opt">Font
              <select value={pos.font} onChange={e => setPos(p => ({ ...p, font: e.target.value as BillingFont }))}>
                {BILLING_FONTS.filter(f => f.id !== "custom" || setup?.font || pos.font === "custom").map(f => (
                  <option key={f.id} value={f.id} disabled={f.id === "custom" && !setup?.font}>{f.id === "custom" && setup?.font ? `Custom (${setup.font.fileName})` : f.label}</option>
                ))}
              </select>
            </label>
          </div>

          {img && (
            <div className="inline wrap billing-size" role="group" aria-label="Letter size">
              <span className="billing-opt">Letter size</span>
              <button type="button" className="icon-btn" aria-label="Smaller letters" disabled={pos.textScale <= TEXT_SCALE.min}
                onClick={() => setTextScale(pos.textScale - TEXT_SCALE.step)}>−</button>
              <input type="range" min={TEXT_SCALE.min} max={TEXT_SCALE.max} step={TEXT_SCALE.step} value={pos.textScale}
                aria-label="Letter size" onChange={e => setTextScale(Number(e.target.value))} />
              <button type="button" className="icon-btn" aria-label="Larger letters" disabled={pos.textScale >= TEXT_SCALE.max}
                onClick={() => setTextScale(pos.textScale + TEXT_SCALE.step)}>+</button>
              <span className="billing-opt-val">{Math.round(pos.textScale * 100)}%</span>
              {pos.textScale !== 1 && <button type="button" className="btn ghost small" onClick={() => setTextScale(1)}>100%</button>}
              {fontWaiting && <span className="hint">{fontFailed === source?.family ? "Font failed to load — reload the page." : "Loading font…"}</span>}
            </div>
          )}

          {adjust && img && (
            <div className="billing-adjust">
              <p className="hint">Drag each marker so its dot sits at the start of its dotted line — the text is printed just above that line. Arrow keys nudge the selected marker (Shift = finer).</p>
              <div className="inline wrap">
                <span className="seg">
                  {[...BILLING_FIELDS.map(f => ({ key: f.key as SpotKey, label: f.label })), { key: "items" as SpotKey, label: "Items" }].map(f => (
                    <button type="button" key={f.key} className={selected === f.key ? "on" : ""} onClick={() => setSelected(f.key)}>{f.label}</button>
                  ))}
                </span>
                <label className="billing-opt">Text size
                  <input type="range" min={0.008} max={0.05} step={0.0005} value={sel.size} onChange={e => setSize(selected, Number(e.target.value))} />
                </label>
                <label className="billing-opt" title="Gap between letters, in pixels of your layout. Saved separately for each font.">
                  Letter spacing ({BILLING_FONTS.find(f => f.id === pos.font)?.label})
                  <input type="range" min={SPACING_PX.min} max={SPACING_PX.max} step={SPACING_PX.step} value={spacingPx}
                    onChange={e => setSpacingPx(Number(e.target.value))} />
                  <span className="billing-opt-val">{spacingPx > 0 ? "+" : ""}{spacingPx} px</span>
                  {spacingPx !== 0 && <button type="button" className="btn ghost small" onClick={() => setSpacingPx(0)}>0</button>}
                </label>
                {selected === "items" && <>
                  <label className="billing-opt">Line spacing
                    <input type="range" min={0.015} max={0.12} step={0.0005} value={pos.items.lineGap} onChange={e => setPos(p => ({ ...p, items: { ...p.items, lineGap: Number(e.target.value) } }))} />
                  </label>
                  <label className="billing-opt">Schedule size
                    <input type="range" min={0.008} max={0.05} step={0.0005} value={pos.items.doseSize} onChange={e => setPos(p => ({ ...p, items: { ...p.items, doseSize: Number(e.target.value) } }))} />
                  </label>
                  <label className="billing-opt check"><input type="checkbox" checked={pos.items.numbered} onChange={e => setPos(p => ({ ...p, items: { ...p.items, numbered: e.target.checked } }))} /> Numbered</label>
                </>}
              </div>
            </div>
          )}

          {img ? (
            <div className="billing-stage" ref={stageRef}>
              <canvas ref={canvasRef} className="billing-canvas" />
              {adjust && [...BILLING_FIELDS.map(f => ({ key: f.key as SpotKey, label: f.label })), { key: "items" as SpotKey, label: "Items" }].map(f => {
                const s = spotOf(f.key);
                return (
                  <button type="button" key={f.key} className={`billing-handle${selected === f.key ? " on" : ""}`}
                    style={{ left: `${s.x * 100}%`, top: `${s.y * 100}%` }}
                    aria-label={`${f.label} position`} title={`${f.label}: drag onto the dotted line`}
                    onPointerDown={e => startDrag(f.key, e)}
                    onKeyDown={e => { if (nudge(f.key, e.key, e.shiftKey)) e.preventDefault(); }}
                    onFocus={() => setSelected(f.key)}>
                    <span className="billing-handle-tag">{f.label}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="placeholder">{setup ? "Upload a layout to see the preview." : "Loading…"}</div>
          )}
        </Card>
      </div>
    </div>
  );
}
