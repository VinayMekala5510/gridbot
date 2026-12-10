// Letterhead (.docx) of an Our Company profile: only its page header (logo, company details) and footer are used,
// on top of the Classic invoice body (see classic.ts). Everything else in the file is ignored.
import path from "node:path";
import JSZip from "jszip";

export const MAX_LETTERHEAD_BYTES = 5 * 1024 * 1024;

export class LetterheadError extends Error {}

/** A file a header/footer part refers to (its logo, usually), with its content type. */
export interface LetterheadFile { name: string; data: Buffer; contentType: string }

/** A header or footer of the letterhead, ready to be placed into another document. */
export interface LetterheadPart {
  xml: string;
  /** Its relationships; internal targets are file names in `files`. */
  rels: { id: string; type: string; target: string; external: boolean }[];
  files: LetterheadFile[];
  /** Visible text in the part (company name, address…). */
  hasText: boolean;
}

export interface Letterhead {
  header: LetterheadPart | null;
  footer: LetterheadPart | null;
  /** The letterhead's top/bottom page margins and header/footer distances (twips), so a tall header still fits. */
  margins: Partial<Record<"top" | "bottom" | "header" | "footer", number>>;
  /** Paragraph, character and table styles the header/footer use (whole <w:style> elements). */
  styles: { id: string; xml: string }[];
}

const attrs = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w:]+)="([^"]*)"/gu)].map(m => [m[1], m[2]]));
const resolve = (base: string, target: string) => (target.startsWith("/") ? target.slice(1) : path.posix.normalize(`${base}/${target}`));
const relsOf = (part: string) => `${path.posix.dirname(part)}/_rels/${path.posix.basename(part)}.rels`;
const textOf = (xml: string) => (xml.match(/<w:t(?: [^>]*)?>[^<]*<\/w:t>/gu) ?? []).map(t => t.replace(/<[^>]+>/gu, "")).join("").trim();

function contentType(types: string, part: string): string {
  const over = new RegExp(`<Override [^>]*PartName="/${part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"[^>]*>`, "u").exec(types);
  if (over) return attrs(over[0]).ContentType ?? "";
  const ext = path.posix.extname(part).slice(1).toLowerCase();
  for (const m of types.matchAll(/<Default [^>]*>/gu)) {
    const a = attrs(m[0]);
    if ((a.Extension ?? "").toLowerCase() === ext) return a.ContentType ?? "";
  }
  return "application/octet-stream";
}

/** Reads a letterhead .docx; throws LetterheadError when it is not one Word can use, or has no header and no footer. */
export async function readLetterhead(docx: Buffer): Promise<Letterhead> {
  if (docx.length > MAX_LETTERHEAD_BYTES) throw new LetterheadError("The letterhead must be 5 MB or smaller");
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(docx);
  } catch {
    throw new LetterheadError("This is not a Word .docx file (save it from Word as .docx and try again)");
  }
  const doc = await zip.file("word/document.xml")?.async("string");
  if (!doc) throw new LetterheadError("This .docx has no document body (save it from Word as .docx and try again)");
  if (doc.includes("purl.oclc.org/ooxml/wordprocessingml")) throw new LetterheadError("Save the letterhead as a normal Word Document (.docx), not Strict Open XML");
  const body = doc.slice(0, doc.lastIndexOf("</w:body>"));
  const sect = body.slice(body.lastIndexOf("<w:sectPr"));
  if (!sect.startsWith("<w:sectPr")) throw new LetterheadError("This .docx has no page setup (save it from Word as .docx and try again)");

  const docRels = await zip.file("word/_rels/document.xml.rels")?.async("string") ?? "";
  const target = new Map([...docRels.matchAll(/<Relationship [^>]*>/gu)].map(m => attrs(m[0])).map(a => [a.Id, a.Target]));
  const types = await zip.file("[Content_Types].xml")?.async("string") ?? "";

  async function part(kind: "header" | "footer"): Promise<LetterheadPart | null> {
    const refs = [...sect.matchAll(new RegExp(`<w:${kind}Reference [^>]*>`, "gu"))].map(m => attrs(m[0]));
    // The normal page's header; a first-page-only header when that is all there is.
    const ref = ["default", "first", "even"].map(t => refs.find(r => r["w:type"] === t)).find(Boolean);
    const name = ref && target.get(ref["r:id"]);
    if (!name) return null;
    const partPath = resolve("word", name);
    const xml = await zip.file(partPath)?.async("string");
    if (!xml) return null;
    const relsXml = await zip.file(relsOf(partPath))?.async("string") ?? "";
    const rels: LetterheadPart["rels"] = [];
    const files: LetterheadFile[] = [];
    for (const m of relsXml.matchAll(/<Relationship [^>]*>/gu)) {
      const a = attrs(m[0]);
      if (a.TargetMode === "External") {
        rels.push({ id: a.Id, type: a.Type, target: a.Target, external: true });
        continue;
      }
      const file = resolve(path.posix.dirname(partPath), a.Target);
      const data = await zip.file(file)?.async("nodebuffer");
      if (!data) continue;
      const fileName = `${kind}-${path.posix.basename(file)}`;
      files.push({ name: fileName, data, contentType: contentType(types, file) });
      rels.push({ id: a.Id, type: a.Type, target: fileName, external: false });
    }
    // Numbered lists would need the letterhead's numbering definitions: written as plain paragraphs instead.
    const clean = xml.replace(/<w:numPr>.*?<\/w:numPr>/gsu, "");
    return { xml: clean, rels, files, hasText: textOf(clean).length > 0 };
  }

  const header = await part("header");
  const footer = await part("footer");
  if (!header && !footer) throw new LetterheadError("This .docx has no page header or footer — put the logo and company details in Word's Header and Footer, then upload it again");

  const pgMar = /<w:pgMar [^>]*>/u.exec(sect);
  const margins: Letterhead["margins"] = {};
  if (pgMar) {
    const a = attrs(pgMar[0]);
    for (const k of ["top", "bottom", "header", "footer"] as const) {
      const v = Number(a[`w:${k}`]);
      if (Number.isFinite(v) && v >= 0) margins[k] = Math.abs(v);
    }
  }

  // Styles used by the header/footer, with the styles they are based on.
  const stylesXml = await zip.file("word/styles.xml")?.async("string") ?? "";
  const styleXml = (id: string) => new RegExp(`<w:style [^>]*w:styleId="${id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}"[^>]*>.*?</w:style>`, "su").exec(stylesXml)?.[0];
  const styles: Letterhead["styles"] = [];
  const queue = [header?.xml ?? "", footer?.xml ?? ""].flatMap(x => [...x.matchAll(/<w:(?:pStyle|rStyle|tblStyle) w:val="([^"]+)"/gu)].map(m => m[1]));
  while (queue.length) {
    const id = queue.shift()!;
    if (styles.some(s => s.id === id)) continue;
    const xml = styleXml(id);
    if (!xml) continue;
    styles.push({ id, xml });
    for (const m of xml.matchAll(/<w:(?:basedOn|link) w:val="([^"]+)"/gu)) queue.push(m[1]);
  }
  return { header, footer, margins, styles };
}

/** Upload check. */
export async function checkLetterhead(docx: Buffer): Promise<void> {
  await readLetterhead(docx);
}
