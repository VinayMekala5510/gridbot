import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import JSZip from "jszip";
import { looksLikeWallet } from "../../shared/invoices";
import { writeWorkbook, type BookCell } from "../invoices/sheet";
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

/** A typed wallet address; "" → null. */
function cleanWalletInput(raw: unknown): string | null {
  const w = raw === null || raw === undefined ? "" : String(raw).trim();
  if (!w) return null;
  if (w.length > 120 || /\s/u.test(w) || !looksLikeWallet(w)) throw new AgentiumError("Wallet address doesn't look like a SOL / TRX / EVM / BTC address");
  return w;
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
  private walletsFilled: Promise<void> | null = null;

  /**
   * Once per server start: rows saved before wallet addresses were read get theirs from the stored original file
   * (a one-invoice file → its wallet; a list → the record with the same date and amount).
   */
  private fillWallets(): Promise<void> {
    this.walletsFilled ??= (async () => {
      const rows = (await this.store.listAgentiumInvoices()).filter(r => !r.wallet && r.fileHash);
      for (const hash of new Set(rows.map(r => r.fileHash as string))) {
        try {
          const file = await this.store.getAgentiumFile(hash);
          if (!file) continue;
          const mine = rows.filter(r => r.fileHash === hash);
          const recs = (await extractInvoices(file.fileName, file.data)).records;
          for (const r of mine) {
            const rec = recs.length === 1 && mine.length === 1 ? recs[0]
              : recs.find(x => x.date === r.date && !!x.amount && !!r.amount && new Decimal(x.amount).eq(r.amount));
            if (rec?.wallet) await this.store.updateAgentiumInvoice(r.id, { date: r.date, amount: r.amount, tokens: r.tokens, wallet: rec.wallet });
          }
        } catch { /* unreadable now: leave it */ }
      }
    })().catch(() => {});
    return this.walletsFilled;
  }

  private company(id: unknown): AgentiumCompany {
    if (!isAgentiumCompany(id)) throw new AgentiumError("Unknown company");
    return id;
  }

  async state(): Promise<AgentiumState> {
    await this.fillWallets();
    const invoices = await this.store.listAgentiumInvoices();
    const summaries: AgentiumSummary[] = AGENTIUM_COMPANIES.map(c => {
      const mine = invoices.filter(i => i.company === c.id);
      const dates = mine.map(i => i.date).filter((d): d is string => !!d).sort();
      return {
        company: c.id, name: c.name, count: mine.length,
        total: sum(mine.map(i => i.amount)), tokens: sum(mine.map(i => i.tokens)),
        from: dates[0] ?? null, to: dates[dates.length - 1] ?? null,
        needsReview: mine.filter(i => !i.date || !i.amount).length,
        paid: sum(mine.filter(i => i.paid).map(i => i.amount)), pending: sum(mine.filter(i => !i.paid).map(i => i.amount)),
        paidCount: mine.filter(i => i.paid).length, pendingCount: mine.filter(i => !i.paid).length,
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
      added.push(await this.store.addAgentiumInvoice({ company, date: r.date, amount: r.amount, tokens: r.tokens, wallet: r.wallet, sourceFile: name, fileHash: hash }));
    }
    return { fileName: name, status: "added", added, message: `${added.length} invoice${added.length === 1 ? "" : "s"} added`, warnings };
  }

  /** A typed-in invoice (no file). */
  async add(companyId: unknown, v: { date?: unknown; amount?: unknown; tokens?: unknown; wallet?: unknown }): Promise<AgentiumInvoice> {
    const company = this.company(companyId);
    const date = cleanDate(v.date), amount = cleanNumber(v.amount, "Amount"), tokens = cleanNumber(v.tokens, "Tokens");
    const wallet = cleanWalletInput(v.wallet);
    if (!date) throw new AgentiumError("Enter the invoice date");
    if (!amount) throw new AgentiumError("Enter the amount");
    return this.store.addAgentiumInvoice({ company, date, amount, tokens, wallet, sourceFile: null, fileHash: null });
  }

  /** Saves an edited row. A missing `wallet` keeps the saved one; "" clears it. */
  async update(id: number, v: { date?: unknown; amount?: unknown; tokens?: unknown; wallet?: unknown }): Promise<AgentiumInvoice> {
    const date = cleanDate(v.date), amount = cleanNumber(v.amount, "Amount"), tokens = cleanNumber(v.tokens, "Tokens");
    if (!date) throw new AgentiumError("Enter the invoice date");
    if (!amount) throw new AgentiumError("Enter the amount");
    const current = (await this.store.listAgentiumInvoices()).find(i => i.id === id);
    if (!current) throw new AgentiumError("This invoice no longer exists");
    const wallet = v.wallet === undefined ? current.wallet : cleanWalletInput(v.wallet);
    const row = await this.store.updateAgentiumInvoice(id, { date, amount, tokens, wallet });
    if (!row) throw new AgentiumError("This invoice no longer exists");
    return row;
  }

  /** Marks an invoice paid or unpaid. */
  async setPaid(id: number, paid: boolean): Promise<AgentiumInvoice> {
    const row = await this.store.setAgentiumPaid(id, paid);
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

  /** Every stored original invoice file: AGENTIUM/<COMPANY>/<file>, one folder per company (empty ones too). */
  async zip(): Promise<{ fileName: string; data: Buffer; files: number }> {
    const rows = sortInvoices(await this.store.listAgentiumInvoices());
    const zip = new JSZip();
    const root = zip.folder("AGENTIUM")!;
    let files = 0;
    for (const c of AGENTIUM_COMPANIES) {
      const dir = root.folder(c.name)!;
      const used = new Set<string>(), seen = new Set<string>();
      for (const r of rows) {
        if (r.company !== c.id || !r.fileHash || seen.has(r.fileHash)) continue;
        seen.add(r.fileHash);
        const file = await this.store.getAgentiumFile(r.fileHash);
        if (!file) continue;
        dir.file(uniqueName(r.sourceFile ?? file.fileName, used), file.data, { date: new Date(file.createdAt) });
        files++;
      }
    }
    const data = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
    return { fileName: "AGENTIUM.zip", data, files };
  }

  /**
   * AGENTIUM.xlsx: one sheet per company with Date | Amount | Tokens | Wallet Address | Status, oldest first,
   * then Total, Paid and Pending rows (formulas, so changing a Status in Excel updates them).
   */
  async masterXlsx(): Promise<{ fileName: string; data: Buffer }> {
    await this.fillWallets();
    const all = sortInvoices(await this.store.listAgentiumInvoices());
    const sheets = AGENTIUM_COMPANIES.map(c => {
      const mine = all.filter(i => i.company === c.id);
      const body: BookCell[][] = mine.map(i => [
        i.date ? { num: i.date, fmt: "date" } : "",
        i.amount ? { num: i.amount, fmt: "money" } : "",
        i.tokens ? { num: i.tokens, fmt: "int" } : "",
        i.wallet ?? "",
        i.paid ? "Paid" : "Unpaid",
      ]);
      const last = body.length + 1;
      const total: BookCell[] = [
        { text: "Total", total: true },
        { num: sum(mine.map(i => i.amount)), fmt: "money", total: true, sum: [2, last] },
        { num: sum(mine.map(i => i.tokens)), fmt: "int", total: true, sum: [2, last] },
        { text: "", total: true },
        { text: "", total: true },
      ];
      const by = (label: string, paid: boolean): BookCell[] => [
        { text: label },
        { num: sum(mine.filter(i => i.paid === paid).map(i => i.amount)), fmt: "money", formula: last >= 2 ? `SUMIF(E2:E${last},"${paid ? "Paid" : "Unpaid"}",B2:B${last})` : undefined },
        "", "", "",
      ];
      return {
        name: c.name, widths: [14, 18, 20, 50, 10],
        rows: [["Date", "Amount", "Tokens", "Wallet Address", "Status"], ...body, total, by("Paid", true), by("Pending", false)],
      };
    });
    return { fileName: "AGENTIUM.xlsx", data: await writeWorkbook(sheets) };
  }
}

/** Names inside one folder stay unique: "a.pdf", "a (2).pdf", … */
function uniqueName(name: string, used: Set<string>): string {
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]/gu, "_").trim() || "invoice";
  let out = safe;
  for (let n = 2; used.has(out.toLowerCase()); n++) out = safe.replace(/(\.[^.]*)?$/u, m => ` (${n})${m}`);
  used.add(out.toLowerCase());
  return out;
}

/** Oldest first; undated invoices last; then in the order they were added. */
export function sortInvoices(rows: AgentiumInvoice[]): AgentiumInvoice[] {
  return [...rows].sort((a, b) => (a.date === b.date ? a.id - b.id : !a.date ? 1 : !b.date ? -1 : a.date < b.date ? -1 : 1));
}
