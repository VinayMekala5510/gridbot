// Invoices: types and helpers shared by the server and the dashboard. Keep free of server-only imports.

/**
 * "from" = SALES: invoices our company issues to clients (orange template).
 * "to" = VENDOR: payment vouchers our company issues for what it paid each vendor, one per vendor per day
 * (teal template). The issuer is always one of our own company profiles; the vendor is the payee.
 */
export type InvoiceMode = "from" | "to";

/**
 * sender = "Our Company" (issuer in both modes), client = SALES "Bill To", vendor = VENDOR payee ("Paid To").
 * company = older VENDOR issuer profiles (no longer used on the page; kept so saved rows still load).
 */
export type InvoicePartyKind = "sender" | "client" | "vendor" | "company";

export interface InvoiceParty {
  id: number;
  kind: InvoicePartyKind;
  name: string;
  address: string;
  /** Email and/or phone. */
  contact: string;
  /** Shortcut for document numbers ("IDMG" → IDMG-001, IDMG-002, …); "" = the page's default numbering. */
  prefix: string;
  /** PNG/JPEG data URL, or null (no logo: only the name is shown). */
  logo: string | null;
  /** Page design of the documents this company issues (Our Company profiles). */
  layout: DocLayout;
  createdAt: number;
}

/** Page designs for generated documents; each issuing company uses one: "classic" or "m01" … "m50". */
export type DocLayout = "classic" | `m${string}`;

/** The design axes the 50 models are combined from. */
export const HEADER_STYLES = ["Classic Split", "Full-Width Dark Banner", "Centered Minimal", "Left Vertical Sidebar Strip", "Right-Aligned Executive Block"] as const;
export const DETAIL_STYLES = ["Two-Column Side-by-Side", "Horizontal Summary Strip", "Top-Right Bordered Grid Box"] as const;
export const TABLE_STYLES = ["Colored Header Grid", "Borderless Horizontal Dividers", "Alternating Shaded Rows + Detached Total Card", "Thick Left-Accent Boxed Table"] as const;
export const TYPE_FAMILIES = [
  { name: "Serif", fonts: ["Georgia", "Times New Roman"] },
  { name: "Sans-Serif", fonts: ["Calibri", "Segoe UI", "Arial"] },
  { name: "Modern Clean", fonts: ["Verdana", "Tahoma"] },
] as const;
export const WALLET_STYLES = ["Bottom Callout Card", "Inline Footer Bar", "Side Summary Box"] as const;

/** Colour palettes of the models on SALES invoices (accent: headings, bars, totals; soft: tinted fills). */
export const MODEL_PALETTES = [
  { name: "Navy Blue", accent: "1E3A8A", soft: "EFF6FF" },
  { name: "Emerald Green", accent: "047857", soft: "ECFDF5" },
  { name: "Royal Indigo", accent: "4338CA", soft: "EEF2FF" },
  { name: "Deep Teal", accent: "0F766E", soft: "F0FDFA" },
  { name: "Slate Charcoal", accent: "334155", soft: "F1F5F9" },
  { name: "Burgundy", accent: "881337", soft: "FFF1F2" },
  { name: "Warm Amber", accent: "C2410C", soft: "FFF7ED" },
  { name: "Steel Blue", accent: "2B6CB0", soft: "EBF4FB" },
  { name: "Forest Green", accent: "166534", soft: "F0FDF4" },
  { name: "Royal Purple", accent: "6B21A8", soft: "FAF5FF" },
] as const;
/** Classic keeps the original orange. */
export const CLASSIC_PALETTE = { name: "Orange", accent: "F97316", soft: "FFF7ED" } as const;

export const MODEL_COUNT = 50;

/** Indexes into the style lists above, plus the font picked from the family. */
export interface LayoutSpec { header: number; details: number; table: number; family: number; font: string; wallet: number; palette: number }

/**
 * Model n (1–50) → its combination. Header, details and table cycle with periods 5, 3 and 4, so the
 * first 60 combinations are all different; typography and wallet styles step more slowly.
 */
export function layoutSpec(id: DocLayout): LayoutSpec | null {
  const m = /^m(\d{2})$/u.exec(id);
  if (!m) return null;
  const i = Number(m[1]) - 1;
  if (i < 0 || i >= MODEL_COUNT) return null;
  const family = Math.floor(i / 4) % TYPE_FAMILIES.length;
  const fonts = TYPE_FAMILIES[family].fonts;
  return { header: i % 5, details: i % 3, table: i % 4, family, font: fonts[Math.floor(i / 12) % fonts.length], wallet: Math.floor(i / 3) % 3,
    // Shifted by 3 every ten models so a colour does not always come with the same header.
    palette: (i + Math.floor(i / 10) * 3) % MODEL_PALETTES.length };
}

/** SALES colours of a layout: its model palette, or orange for Classic. */
export function modelPalette(id: DocLayout): { name: string; accent: string; soft: string } {
  const s = layoutSpec(id);
  return s ? MODEL_PALETTES[s.palette] : CLASSIC_PALETTE;
}

const modelId = (n: number) => `m${String(n).padStart(2, "0")}` as DocLayout;

export const DOC_LAYOUTS: { id: DocLayout; name: string; hint: string }[] = [
  { id: "classic", name: "Classic (original String Fintech invoice)", hint: "Your original invoice: logo top right, company and address left, \"Invoice\" right; double orange rules around Bill To; yellow DESCRIPTION | AMOUNT (USD) header; Total row; Wallet Details. Arial and Calibri." },
  ...Array.from({ length: MODEL_COUNT }, (_, k) => {
    const id = modelId(k + 1);
    const s = layoutSpec(id)!;
    return {
      id, name: `Model ${String(k + 1).padStart(2, "0")}`,
      hint: `${HEADER_STYLES[s.header]} header · ${DETAIL_STYLES[s.details]} details · ${TABLE_STYLES[s.table]} · ${s.font} (${TYPE_FAMILIES[s.family].name}) · Wallet: ${WALLET_STYLES[s.wallet]} · ${MODEL_PALETTES[s.palette].name}`,
    };
  }),
];

/**
 * A Document Model written in a sheet → its id: "Classic"; "Model 5", "model5", "Model 05", "5", "05" → m05 (1–50).
 * Case, spaces, "-", "_" and "." are ignored. null = not a model.
 */
export function parseDocLayout(text: string): DocLayout | null {
  const t = text.toLowerCase().replace(/[\s._-]+/gu, "");
  if (t === "classic") return "classic";
  const m = /^(?:model)?0*(\d{1,2})$/u.exec(t);
  const n = m ? Number(m[1]) : 0;
  return n >= 1 && n <= MODEL_COUNT ? (`m${String(n).padStart(2, "0")}` as DocLayout) : null;
}

/** Letters changed, added or removed to turn a into b. */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}

/**
 * Like parseDocLayout, but also reads small typos in a sheet cell: "mpdel1", "modle 7", "mdl 12", "m5", "clasic".
 * `guessed` = the text was not written exactly (the upload says how it was read).
 */
export function readDocLayout(text: string): { layout: DocLayout | null; guessed: boolean } {
  const exact = parseDocLayout(text);
  if (exact) return { layout: exact, guessed: false };
  const t = text.toLowerCase().replace(/[\s._-]+/gu, "");
  if (t.length >= 5 && /^[a-z]+$/u.test(t) && editDistance(t, "classic") <= 2) return { layout: "classic", guessed: true };
  const m = /^([a-z]{1,8})0*(\d{1,2})$/u.exec(t);
  if (!m) return { layout: null, guessed: false };
  const word = m[1];
  const ok = ["m", "md", "mdl", "mod", "no", "layout"].includes(word) || (word.length >= 3 && editDistance(word, "model") <= 2);
  const n = Number(m[2]);
  return ok && n >= 1 && n <= MODEL_COUNT ? { layout: `m${String(n).padStart(2, "0")}` as DocLayout, guessed: true } : { layout: null, guessed: false };
}

export const isDocLayout = (v: unknown): v is DocLayout => typeof v === "string" && (v === "classic" || layoutSpec(v as DocLayout) !== null);

export interface InvoiceWallet {
  id: number;
  /** Network / coin label, e.g. "SOL". */
  label: string;
  address: string;
  /** The Our Company that receives payments on this wallet (null = a client's wallet, e.g. saved from a payments file). */
  partyId: number | null;
  createdAt: number;
}

/** Network family of a wallet label (SOL, TRC20, ERC20, BEP20, …), or null when the label does not say. */
export function labelNetwork(label: string): string | null {
  const l = label.trim().toUpperCase();
  if (/\b(TRX|TRON|TRC-?20)\b/.test(l)) return "TRX";
  if (/\b(SOL|SOLANA|SPL)\b/.test(l)) return "SOL";
  if (/\b(ETH|ERC-?20|BSC|BNB|BEP-?20|EVM|POLYGON|MATIC|ARB|ARBITRUM|BASE|OP|OPTIMISM|AVAX)\b/.test(l)) return "EVM";
  if (/\b(BTC|BITCOIN)\b/.test(l)) return "BTC";
  return null;
}

/** Network family of a wallet address by its format, or null when it is not recognised. */
export function addressNetwork(address: string): string | null {
  const a = address.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) return "EVM";
  if (/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)) return "TRX";
  // (Legacy 1…/3… Bitcoin addresses look like Solana ones, so only bc1… is read as BTC.)
  if (/^bc1[02-9ac-hj-np-z]{11,71}$/.test(a)) return "BTC";
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return "SOL";
  return null;
}

/** Network / coin label for a wallet saved from an address alone (an 0x address is the same on BSC and ETH). */
export function networkLabel(address: string): string {
  return ({ SOL: "SOL", TRX: "TRX", EVM: "BSC/ETH", BTC: "BTC" } as Record<string, string>)[addressNetwork(address) ?? ""] ?? "Wallet";
}

export function walletNetwork(w: { label: string; address: string }): string | null {
  return labelNetwork(w.label) ?? addressNetwork(w.address);
}

/**
 * The wallet printed under Wallet Details on a SALES invoice. When the issuing Our Company has its own saved
 * wallet(s), the client pays that company, so its receiving wallet is printed: the one last added, edited or
 * selected for it in Payment wallets (`primaryId`) always wins; else the row's wallet if it is one of
 * them, else the one on the same network as the row's (payments file) wallet, else its first one (also for a row
 * with no wallet). Only an Our Company with no saved wallet at all prints the row's wallet (e.g. an outside company
 * invoicing STRING FINTECH); with no row wallet either, none is printed.
 */
export function receivingWallet<W extends Pick<InvoiceWallet, "id" | "label" | "address" | "partyId">>(
  wallets: W[], senderId: number | null | undefined, rowWallet: W | null | undefined, primaryId?: number | null,
): W | null {
  const own = senderId == null ? [] : wallets.filter(w => w.partyId === senderId);
  if (!own.length) return rowWallet ?? null;
  const primary = primaryId == null ? undefined : own.find(w => w.id === primaryId);
  if (primary) return primary;
  if (rowWallet && own.some(w => w.id === rowWallet.id)) return rowWallet;
  const net = rowWallet ? walletNetwork(rowWallet) : null;
  return (net && own.find(w => walletNetwork(w) === net)) || own[0];
}

/** "STRING FINTECH HK LTD. — SOL — 2wPsp7…Q97d" (company left out for a client's wallet). */
export function walletOptionLabel(w: Pick<InvoiceWallet, "label" | "address" | "partyId">, parties: { id: number; name: string }[]): string {
  const owner = w.partyId == null ? undefined : parties.find(p => p.id === w.partyId);
  const short = w.address.length > 14 ? `${w.address.slice(0, 6)}…${w.address.slice(-4)}` : w.address;
  return [owner?.name, w.label, short].filter(Boolean).join(" — ");
}

export interface InvoiceHistoryRow {
  id: number;
  mode: InvoiceMode;
  batchId: string;
  number: string;
  /** YYYY-MM-DD */
  date: string;
  issuer: string;
  billTo: string;
  description: string;
  total: string;
  fileName: string;
  createdAt: number;
}

/** Description of line 1 on every invoice / voucher. */
export const DEFAULT_DESCRIPTION = "Advertising Services";

/** A saved description (from the uploaded Descriptions list), offered for lines 2+. */
export interface InvoiceDescription {
  id: number;
  text: string;
}

/** One line of a SALES invoice with several payments on its date. */
export interface InvoiceLine {
  description: string;
  amount: string;
  wallet?: string;
  /** Where an uploaded line's description came from (display only). */
  from?: LineSource;
}

/**
 * file = the payments file's Description column, wallet = remembered for that wallet, default = the lines 2+ default,
 * list = taken in turn from the saved Descriptions list (nothing else applied).
 */
export type LineSource = "file" | "wallet" | "default" | "list";

/** Hands out the saved Descriptions list in order, starting again after the last one ("" when the list is empty). */
export function descriptionRotor(texts: string[]): () => string {
  const list = texts.map(t => t.trim()).filter(Boolean);
  let k = 0;
  return () => (list.length ? list[k++ % list.length] : "");
}

/** Lines 2+ (index ≥ 1) with no description get the next saved description; others are returned unchanged. */
export function fillBlankLines<L extends { description?: string; from?: LineSource }>(lines: L[], next: () => string): L[] {
  return lines.map((l, k) => {
    if (k === 0 || (l.description ?? "").trim()) return l;
    const text = next();
    return text ? { ...l, description: text, from: "list" as const } : l;
  });
}

/** A saved Wallet Address → description, per mode: lines 2+ ("client" / "vendor"), or a SALES line 1 picked by hand ("client-1"). */
export interface WalletDescription {
  kind: "client" | "vendor" | "client-1";
  wallet: string;
  text: string;
}

/**
 * One row of the FROM form = one invoice. Usually one line (description + amount); with `lines` (2 or more)
 * the invoice has one line per payment: line 1 uses `description`, lines 2+ their own description.
 */
export interface FromRow {
  number: string;
  date: string;
  description: string;
  amount: string;
  lines?: InvoiceLine[];
  walletId: number | null;
  /** Bill To for this row; null/missing = the Bill To chosen at the top of the page. */
  clientId?: number | null;
  /** Client this row's wallet was linked to before the upload (null = a new wallet). Display only. */
  linkedTo?: number | null;
  /** Our Company issuing this invoice; null/missing = the Our Company chosen at the top of the page. */
  senderId?: number | null;
  /** Our Company this row's wallet was remembered with before the upload (null = none). Display only. */
  senderLinked?: number | null;
  /** Where line 1's description came from on upload (default = "Advertising Services", the list being empty). */
  descFrom?: LineSource;
  /** Line 1 was changed by hand: remembered for the wallet on Generate. */
  descEdited?: boolean;
}

/** One payment of a TO-mode day. */
export interface DayPayment {
  wallet: string;
  amount: string;
  /** Line description for lines 2+ (line 1 uses the voucher's description). */
  description?: string;
  /** Where an uploaded line's description came from (display only). */
  from?: LineSource;
}

/** One VENDOR voucher: every payment to one vendor on one date, summed. */
export interface DayRecord {
  number: string;
  date: string;
  description: string;
  /** Paid To; null = the default vendor chosen on the page. */
  vendorId: number | null;
  payments: DayPayment[];
  /** Vendor these wallets were linked to before the upload (null = new wallets). Display only. */
  linkedTo?: number | null;
  /** Our Company issuing this voucher; null/missing = the Our Company chosen on the page. */
  companyId?: number | null;
  /** Our Company these wallets were remembered with before the upload (null = none). Display only. */
  companyLinked?: number | null;
}

/** Descriptions of each line: line 1 = the document's description (default Advertising Services), lines 2+ their own. */
export function lineDescriptions(first: string, rest: (string | undefined)[]): string[] {
  return [first.trim() || DEFAULT_DESCRIPTION, ...rest.map(d => (d ?? "").trim())];
}

export interface InvoiceSetup {
  parties: Record<InvoicePartyKind, InvoiceParty[]>;
  wallets: InvoiceWallet[];
  /** Our Company id → the wallet last added, edited or selected for it in Payment wallets: printed on all its invoices. */
  primaryWallets: Record<number, number>;
  /** Next counter per shortcut, from the documents already generated (SALES = from, VENDOR = to). */
  counters: Record<InvoiceMode, Record<string, number>>;
  /** Uploaded descriptions for lines 2+, in upload order. */
  descriptions: InvoiceDescription[];
  /** Description filled into lines 2+ on upload (one of `descriptions`); "" = left for the user to choose. */
  lineDefault: string;
  /** The last company list uploaded per kind (kept across reloads until it is removed). */
  lists: Partial<Record<InvoicePartyKind, UploadedList>>;
  /** Our Company id → file name of its uploaded letterhead (.docx): its header, logo and footer go on Classic invoices. */
  letterheads: Record<number, string>;
  /** The last uploaded Descriptions file (kept across reloads until it is removed). */
  descriptionsFile: UploadedDescriptions | null;
}

/** An uploaded company list: its file name, import counts and the profiles it saved that still exist. */
export interface UploadedList { name: string; ids: number[]; added: number; updated: number; unchanged: number }

/** The last uploaded Descriptions file: its name, counts and the saved descriptions it holds that still exist. */
export interface UploadedDescriptions { name: string; ids: number[]; added: number; existing: number }

/**
 * A saved Wallet Address → party link: client (SALES Bill To), vendor (VENDOR Paid To), or the Our Company that
 * issued that wallet's documents (co-sales = SALES invoices, co-vendor = VENDOR vouchers).
 */
export interface WalletLink {
  kind: "client" | "vendor" | "co-sales" | "co-vendor";
  wallet: string;
  partyId: number;
  /** Kept so the link still finds the party after it is deleted and uploaded again under the same name. */
  partyName: string;
}

/**
 * Next record/invoice number: the last group of digits goes up by `step`, keeping its width
 * ("INV-2026/084" → "INV-2026/085", "#0099" → "#0100", "BILL-903A" → "BILL-904A").
 * A number with no digits gets "-2", "-3", … appended.
 */
export function incrementNumber(value: string, step = 1): string {
  if (step === 0) return value;
  const m = value.match(/^(.*?)(\d+)(\D*)$/u);
  if (!m) return `${value}-${1 + step}`;
  const [, head, digits, tail] = m;
  const next = (BigInt(digits) + BigInt(step)).toString();
  return `${head}${next.padStart(digits.length, "0")}${tail}`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** True for a real calendar date written as YYYY-MM-DD. */
export function isIsoDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

/** YYYY-MM-DD plus `days`. */
export function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** YYYY-MM-DD plus `months`; the day is kept, or the month's last day when it is shorter (31 Jan + 1 month = 28/29 Feb). */
export function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return `${first.getUTCFullYear()}-${pad(first.getUTCMonth() + 1)}-${pad(Math.min(d, last))}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-01" → "01 Dec 2026" (unambiguous on every document). */
export function displayDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${pad(d)} ${MONTHS[m - 1]} ${y}`;
}

/** "1234.5" → "1,234.50" */
export function money(value: string | number): string {
  const n = Number(value);
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 8 });
}

/* ── Shortcut numbering: IDMG-001, IDMG-002, … one sequence per shortcut, continuing across uploads. ── */

/** "idmg " → "IDMG" (letters and digits only, at most 12). */
export function cleanPrefix(raw: string): string {
  return String(raw ?? "").toUpperCase().replace(/[^A-Z0-9]/gu, "").slice(0, 12);
}

/** IDMG + 3 → "IDMG-003" (at least 3 digits). */
export function prefixNumber(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(3, "0")}`;
}

/** Numbers already issued → next counter per shortcut ("IDMG-002" → { IDMG: 3 }). */
export function nextCounters(numbers: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const n of numbers) {
    const m = /^([A-Za-z0-9]+)-(\d+)$/u.exec(n.trim());
    if (!m) continue;
    const key = m[1].toUpperCase();
    out[key] = Math.max(out[key] ?? 1, Number(m[2]) + 1);
  }
  return out;
}

/** A wallet as written in a sheet → as saved: spaces, invisible characters and quotes removed. */
export function cleanWallet(raw: string): string {
  return String(raw ?? "").replace(/[\s\u00a0\u200b-\u200d\u2060\ufeff"'`]/gu, "");
}

/** Key for matching wallets across files: cleaned, letter case ignored. */
export function walletKey(raw: string): string {
  return cleanWallet(raw).toLowerCase();
}

/** True when a cell looks like a crypto wallet (EVM 0x…, Tron T…, Bitcoin, Solana-style base58), not a street address. */
export function looksLikeWallet(raw: string): boolean {
  const w = cleanWallet(raw);
  return /^0x[0-9a-f]{40}$/iu.test(w) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/u.test(w) || /^bc1[0-9a-z]{20,80}$/u.test(w)
    || /^[1-9A-HJ-NP-Za-km-z]{25,44}$/u.test(w);
}

/** FNV-1a: a small, stable hash (same result in the browser and on the server). */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h;
}

/**
 * Non-sequential shortcut numbers: the first number of a shortcut is 100–499, then each one jumps
 * 8–60 ahead of the last number ever used (WBGP-107 → WBGP-142 → WBGP-195). Always above every earlier
 * number, so a number never repeats and the numbers still follow the invoice order. The jump depends only
 * on the shortcut and the last number, so the page and the server propose the same numbers.
 */
export function spreadNumber(prefix: string, last: number | null): number {
  if (last === null || last < 1) return 100 + (hash(`${prefix}:start`) % 400);
  return last + 8 + (hash(`${prefix}:${last}`) % 53);
}

/**
 * Numbers for a list of documents in order. A party with a shortcut continues its own sequence from
 * `counters` (next free number per shortcut); parties without one share the page's default numbering
 * starting at `fallbackFirst`. With `spread`, shortcut numbers jump ahead by a random-looking gap
 * instead of going up by one (see spreadNumber).
 */
export function numberRows(partyIds: (number | null)[], prefixOf: (id: number | null) => string,
  counters: Record<string, number>, fallbackFirst: string, spread = false): string[] {
  const next = { ...counters };
  let k = 0;
  return partyIds.map(id => {
    const prefix = prefixOf(id);
    if (prefix) {
      const n = spread ? spreadNumber(prefix, next[prefix] ? next[prefix] - 1 : null) : next[prefix] ?? 1;
      next[prefix] = n + 1;
      return prefixNumber(prefix, n);
    }
    return fallbackFirst.trim() ? incrementNumber(fallbackFirst.trim(), k++) : "";
  });
}
