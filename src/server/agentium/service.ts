import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { AGENTIUM_COMPANIES, AGENTIUM_MAX_FILE, companyName, isAgentiumCompany, showDate } from "../../shared/agentium";
import type { AgentiumCompany, AgentiumInvoice, AgentiumState, AgentiumSummary, AgentiumUploadResult } from "../../shared/agentium";
import type { Store } from "../store/types";
import { ExtractError, extractInvoices, findDate } from "./extract";

export class AgentiumError extends Error {}

/** "data:...;base64,xxxx" or bare base64 → bytes. */
const decode = (data: string) => Buffer.from(data.replace(/^data:[^,]*,/u, ""), "base64");

/** A typed number → plain decimal string; "" → null. Commas, spaces and currency marks are ignored. */
function cleanNumber(raw: unknown, what: string): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).replace(/[,\s]/gu, "").replace(/^(usd|usdt|usdc|inr|us\$|\$|₹|rs\.?)/iu, "").replace(/(usd|usdt|usdc|inr)$/iu, "");
  if (!s) return null;
  if (!/^\d+(\.\d+)?$/u.test(s)) throw new AgentiumError(`${what} must be a number`);
  const d = new Decimal(s);
  if (d.gt("1e17")) throw new AgentiumError(`${what} is too large`);
  return d.toFixed();
}

function cleanDate(raw: unknown): string | null {
  if (raw === null || raw === undefined || String(raw).trim() === "") return null;
  const d = findDate(String(raw));
  if (!d) throw new AgentiumError("Date must be a real date (e.g. 2026-12-15)");
  return d;
}

/** Content type of a stored invoice file, from its name. */
export function invoiceMime(fileName: string): string {
  const ext = fileName.toLowerCase().split(".").pop();
  return {
    pdf: "application/pdf", csv: "text/csv",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  }[ext ?? ""] ?? "application/octet-stream";
}

const sum = (values: (string | null)[]) => values.reduce((t, v) => (v ? t.plus(v) : t), new Decimal(0)).toFixed();

export class AgentiumService {
  constructor(private readonly store: Store) {}

  private company(id: unknown): AgentiumCompany {
    if (!isAgentiumCompany(id)) throw new AgentiumError("Unknown company");
    return id;
  }

  async state(): Promise<AgentiumState> {
    const invoices = await this.store.listAgentiumInvoices();
    const summaries: AgentiumSummary[] = AGENTIUM_COMPANIES.map(c => {
      const mine = invoices.filter(i => i.company === c.id);
      const dates = mine.map(i => i.date).filter((d): d is string => !!d).sort();
      return {
        company: c.id, name: c.name, count: mine.length,
        total: sum(mine.map(i => i.amount)), tokens: sum(mine.map(i => i.tokens)),
        from: dates[0] ?? null, to: dates[dates.length - 1] ?? null,
        needsReview: mine.filter(i => !i.date || !i.amount).length,
      };
    });
    return { summaries, invoices: sortInvoices(invoices) };
  }

  /** Reads one uploaded invoice file and saves what it contains under the company. */
  async upload(companyId: unknown, fileName: string, data: string): Promise<AgentiumUploadResult> {
    const company = this.company(companyId);
    const name = fileName.trim().slice(0, 200) || "invoice";
    const bytes = decode(data);
    if (!bytes.length) return { fileName: name, status: "error", added: [], message: "The file is empty", warnings: [] };
    if (bytes.length > AGENTIUM_MAX_FILE) return { fileName: name, status: "error", added: [], message: "The file is larger than 15 MB", warnings: [] };
    const hash = createHash("sha256").update(bytes).digest("hex");
    const existing = await this.store.listAgentiumInvoices();
    const same = existing.find(i => i.fileHash === hash);
    if (same) {
      const where = same.company === company ? "" : ` to ${companyName(same.company)}`;
      return {
        fileName: name, status: "duplicate", added: [], warnings: [],
        message: `Already uploaded${where}${same.sourceFile && same.sourceFile !== name ? ` as ${same.sourceFile}` : ""} — skipped`,
      };
    }
    let found;
    try { found = await extractInvoices(name, bytes); } catch (err) {
      if (err instanceof ExtractError) return { fileName: name, status: "error", added: [], message: err.message, warnings: [] };
      throw err;
    }
    const warnings = [...found.warnings];
    // Keep the original file, so it can be viewed or downloaded later from its row(s).
    await this.store.saveAgentiumFile(hash, { fileName: name, mime: invoiceMime(name), data: bytes });
    const added: AgentiumInvoice[] = [];
    for (const r of found.records) {
      // The same date and amount already saved for this company is probably the same invoice in another file.
      const twin = existing.concat(added).find(i => i.company === company && i.date && i.date === r.date && i.amount && r.amount && new Decimal(i.amount).eq(r.amount));
      if (twin) warnings.push(`An invoice of ${r.amount} on ${showDate(r.date)} was already saved${twin.sourceFile ? ` (${twin.sourceFile})` : ""} — check it is not the same one`);
      added.push(await this.store.addAgentiumInvoice({ company, date: r.date, amount: r.amount, tokens: r.tokens, sourceFile: name, fileHash: hash }));
    }
    return { fileName: name, status: "added", added, message: `${added.length} invoice${added.length === 1 ? "" : "s"} added`, warnings };
  }

  /** A typed-in invoice (no file). */
  async add(companyId: unknown, v: { date?: unknown; amount?: unknown; tokens?: unknown }): Promise<AgentiumInvoice> {
    const company = this.company(companyId);
    const date = cleanDate(v.date), amount = cleanNumber(v.amount, "Amount"), tokens = cleanNumber(v.tokens, "Tokens");
    if (!date) throw new AgentiumError("Enter the invoice date");
    if (!amount) throw new AgentiumError("Enter the amount");
    return this.store.addAgentiumInvoice({ company, date, amount, tokens, sourceFile: null, fileHash: null });
  }

  async update(id: number, v: { date?: unknown; amount?: unknown; tokens?: unknown }): Promise<AgentiumInvoice> {
    const date = cleanDate(v.date), amount = cleanNumber(v.amount, "Amount"), tokens = cleanNumber(v.tokens, "Tokens");
    if (!date) throw new AgentiumError("Enter the invoice date");
    if (!amount) throw new AgentiumError("Enter the amount");
    const row = await this.store.updateAgentiumInvoice(id, { date, amount, tokens });
    if (!row) throw new AgentiumError("This invoice no longer exists");
    return row;
  }

  /** Deletes an invoice row; its stored file goes too once no other row (same spreadsheet) uses it. */
  async remove(id: number): Promise<void> {
    const row = (await this.store.listAgentiumInvoices()).find(i => i.id === id);
    if (!row || !(await this.store.deleteAgentiumInvoice(id))) throw new AgentiumError("This invoice no longer exists");
    if (row.fileHash && !(await this.store.listAgentiumInvoices()).some(i => i.fileHash === row.fileHash)) {
      await this.store.deleteAgentiumFile(row.fileHash);
    }
  }

  /** The original uploaded file of an invoice row. */
  async file(id: number): Promise<{ fileName: string; mime: string; data: Buffer }> {
    const row = (await this.store.listAgentiumInvoices()).find(i => i.id === id);
    if (!row) throw new AgentiumError("This invoice no longer exists");
    const file = row.fileHash ? await this.store.getAgentiumFile(row.fileHash) : null;
    if (!file) throw new AgentiumError(row.fileHash ? "The original file of this invoice was not kept" : "This invoice was added by hand — there is no file");
    return { fileName: row.sourceFile ?? file.fileName, mime: file.mime, data: file.data };
  }

  /** The company's table as CSV: Date, Amount, Tokens (oldest first). */
  async csv(companyId: unknown): Promise<{ fileName: string; data: Buffer }> {
    const company = this.company(companyId);
    const rows = sortInvoices((await this.store.listAgentiumInvoices()).filter(i => i.company === company));
    // Amounts with at least two decimals (45500.00); no thousands separators, so spreadsheets read them as numbers.
    const money = (v: string | null) => (v === null ? "" : new Decimal(v).toFixed(Math.max(2, new Decimal(v).decimalPlaces())));
    const lines = ["Date,Amount,Tokens", ...rows.map(r => [r.date ?? "", money(r.amount), r.tokens ?? ""].join(","))];
    const stamp = new Date().toISOString().slice(0, 10);
    return { fileName: `${companyName(company).replace(/\./gu, "-")}-invoices-${stamp}.csv`, data: Buffer.from(lines.join("\r\n") + "\r\n", "utf8") };
  }
}

/** Oldest first; undated invoices last; then in the order they were added. */
export function sortInvoices(rows: AgentiumInvoice[]): AgentiumInvoice[] {
  return [...rows].sort((a, b) => (a.date === b.date ? a.id - b.id : !a.date ? 1 : !b.date ? -1 : a.date < b.date ? -1 : 1));
}
