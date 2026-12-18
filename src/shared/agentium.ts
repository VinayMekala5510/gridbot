// AGENTIUM tab: invoices issued to three client companies (shared by the server and the browser).

export const AGENTIUM_COMPANIES = [
  { id: "agntroyale", name: "AGNTROYALE" },
  { id: "fenaxa", name: "FENAXA.IO" },
  { id: "mycreator", name: "MYCREATOR.FUN" },
] as const;
export type AgentiumCompany = (typeof AGENTIUM_COMPANIES)[number]["id"];
export const isAgentiumCompany = (v: unknown): v is AgentiumCompany => AGENTIUM_COMPANIES.some(c => c.id === v);
export const companyName = (id: AgentiumCompany) => AGENTIUM_COMPANIES.find(c => c.id === id)?.name ?? id;

/** One saved invoice. Date is YYYY-MM-DD; amount and tokens are plain decimal strings. Missing values are null. */
export interface AgentiumInvoice {
  id: number;
  company: AgentiumCompany;
  date: string | null;
  amount: string | null;
  tokens: string | null;
  /** Payment wallet address (SOL / TRX / EVM / BTC) read from the invoice or typed in. */
  wallet: string | null;
  /** Uploaded file name, or null for a manual entry. */
  sourceFile: string | null;
  /** SHA-256 of the uploaded file (blocks uploading the same file twice). */
  fileHash: string | null;
  /** Payment status: every invoice starts unpaid; `paidAt` is when it was marked paid. */
  paid: boolean;
  paidAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AgentiumSummary {
  company: AgentiumCompany;
  name: string;
  count: number;
  total: string;
  tokens: string;
  /** Earliest and latest invoice date, or null when there are no dated invoices. */
  from: string | null;
  to: string | null;
  /** Invoices with a missing date or amount. */
  needsReview: number;
  /** Sum of paid invoices, and of unpaid ones (still to be paid), with their counts. */
  paid: string;
  pending: string;
  paidCount: number;
  pendingCount: number;
}

export interface AgentiumState { summaries: AgentiumSummary[]; invoices: AgentiumInvoice[] }

/** What one uploaded file produced. */
export interface AgentiumUploadResult {
  fileName: string;
  status: "added" | "duplicate" | "error";
  added: AgentiumInvoice[];
  message: string;
  warnings: string[];
}

export const AGENTIUM_ACCEPT = ".pdf,.docx,.xlsx,.csv";
/** Largest invoice file accepted. */
export const AGENTIUM_MAX_FILE = 15 * 1024 * 1024;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** 2026-12-15 → "15 Dec 2026". */
export function showDate(iso: string | null): string {
  const m = iso ? /^(\d{4})-(\d{2})-(\d{2})$/u.exec(iso) : null;
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "—";
}

/** "1234567.5" → "1,234,567.50" (amounts) or "1,234,567.5" (tokens, decimals only when present). */
export function showNumber(value: string | null, money = false): string {
  if (value === null || value === "") return "—";
  const neg = value.startsWith("-");
  const [int, frac = ""] = value.replace(/^-/u, "").split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  const decimals = money ? (frac + "00").slice(0, Math.max(2, frac.replace(/0+$/u, "").length)) : frac.replace(/0+$/u, "");
  return `${neg ? "-" : ""}${grouped}${decimals ? `.${decimals}` : ""}`;
}
