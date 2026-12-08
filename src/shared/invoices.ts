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
  /** PNG/JPEG data URL, or null (no logo: only the name is shown). */
  logo: string | null;
  createdAt: number;
}

export interface InvoiceWallet {
  id: number;
  /** Network / coin label, e.g. "SOL". */
  label: string;
  address: string;
  createdAt: number;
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

/** One row of the FROM form = one invoice with one line. */
export interface FromRow {
  number: string;
  date: string;
  description: string;
  amount: string;
  walletId: number | null;
  /** Bill To for this row; null/missing = the Bill To chosen at the top of the page. */
  clientId?: number | null;
}

/** One payment of a TO-mode day. */
export interface DayPayment {
  wallet: string;
  amount: string;
}

/** One VENDOR voucher: every payment to one vendor on one date, summed. */
export interface DayRecord {
  number: string;
  date: string;
  description: string;
  /** Paid To; null = the default vendor chosen on the page. */
  vendorId: number | null;
  payments: DayPayment[];
}

export interface InvoiceSetup {
  parties: Record<InvoicePartyKind, InvoiceParty[]>;
  wallets: InvoiceWallet[];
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
