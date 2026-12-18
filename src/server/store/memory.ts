import Decimal from "decimal.js";
import type { BotConfig, BotStatus, OrderStatus } from "../../shared/types";
import type {
  DocLayout, InvoiceDescription, InvoiceHistoryRow, InvoiceMode, InvoiceParty, InvoicePartyKind, InvoiceWallet, WalletDescription, WalletLink,
} from "../../shared/invoices";
import type {
  AccountRecord, AgentiumFile, AgentiumInvoiceInput, AlertRecord, BasketPatch, BillingFile, BasketRecord, BotPatch, BotRecord, EventRecord, FillAggregate, FillRecord,
  OrderPatch, OrderRecord, RoundtripRecord, Store,
} from "./types";
import type { AgentiumInvoice } from "../../shared/agentium";

/** In-process store for tests and local development without MySQL. */
export class MemoryStore implements Store {
  readonly kind = "memory" as const;
  accounts: AccountRecord[] = [];
  bots: (BotRecord & { archived: boolean })[] = [];
  orders: OrderRecord[] = [];
  fills: FillRecord[] = [];
  roundtrips: RoundtripRecord[] = [];
  events: EventRecord[] = [];
  private seq = 0;

  async init() {}
  async close() {}

  invoiceParties: (InvoiceParty & { deleted?: boolean })[] = [];
  invoiceWallets: (InvoiceWallet & { deleted?: boolean })[] = [];
  invoices: (InvoiceHistoryRow & { docx: Buffer })[] = [];
  async listInvoiceParties(kind: InvoicePartyKind) {
    return this.invoiceParties.filter(p => p.kind === kind && !p.deleted).map(({ deleted: _d, ...p }) => ({ ...p }));
  }
  async getInvoiceParty(id: number) {
    const p = this.invoiceParties.find(x => x.id === id && !x.deleted);
    if (!p) return null;
    const { deleted: _d, ...rest } = p;
    return { ...rest };
  }
  async saveInvoiceParty(p: { id?: number; kind: InvoicePartyKind; name: string; address: string; contact: string; logo?: string | null; prefix?: string; layout?: DocLayout }) {
    const old = p.id ? this.invoiceParties.find(x => x.id === p.id && !x.deleted) : undefined;
    if (p.id && !old) throw new Error("Profile not found");
    let id: number;
    if (old) {
      Object.assign(old, { name: p.name, address: p.address, contact: p.contact, logo: p.logo === undefined ? old.logo : p.logo, prefix: p.prefix === undefined ? old.prefix : p.prefix, layout: p.layout ?? old.layout });
      id = old.id;
    } else {
      id = ++this.seq;
      this.invoiceParties.push({ id, kind: p.kind, name: p.name, address: p.address, contact: p.contact, prefix: p.prefix ?? "", logo: p.logo ?? null, layout: p.layout ?? "classic", createdAt: Date.now() });
    }
    return (await this.getInvoiceParty(id))!;
  }
  letterheads = new Map<number, { fileName: string; docx: Buffer }>();
  async listLetterheads() { return [...this.letterheads].map(([partyId, f]) => ({ partyId, fileName: f.fileName })); }
  async getLetterhead(partyId: number) { return this.letterheads.get(partyId) ?? null; }
  async saveLetterhead(partyId: number, file: { fileName: string; docx: Buffer } | null) {
    if (file) this.letterheads.set(partyId, file); else this.letterheads.delete(partyId);
  }
  async deleteInvoiceParty(id: number) { const p = this.invoiceParties.find(x => x.id === id); if (p) p.deleted = true; }
  async listInvoiceWallets() { return this.invoiceWallets.filter(w => !w.deleted).map(({ deleted: _d, ...w }) => ({ ...w })); }
  async saveInvoiceWallet(w: { id?: number; label: string; address: string; partyId?: number | null }) {
    const old = w.id ? this.invoiceWallets.find(x => x.id === w.id && !x.deleted) : undefined;
    if (w.id && !old) throw new Error("Wallet not found");
    let id: number;
    if (old) { Object.assign(old, { label: w.label, address: w.address, partyId: w.partyId === undefined ? old.partyId : w.partyId }); id = old.id; }
    else { id = ++this.seq; this.invoiceWallets.push({ id, label: w.label, address: w.address, partyId: w.partyId ?? null, createdAt: Date.now() }); }
    return (await this.listInvoiceWallets()).find(x => x.id === id)!;
  }
  async deleteInvoiceWallet(id: number) { const w = this.invoiceWallets.find(x => x.id === id); if (w) w.deleted = true; }
  async insertInvoice(i: Omit<InvoiceHistoryRow, "id" | "createdAt"> & { docx: Buffer }) {
    const rec = { ...i, id: ++this.seq, createdAt: Date.now() };
    this.invoices.push(rec);
    const { docx: _x, ...row } = rec;
    return row;
  }
  async listInvoices(limit: number) {
    return [...this.invoices].reverse().slice(0, limit).map(({ docx: _x, ...row }) => row);
  }
  async getInvoiceFile(id: number) {
    const i = this.invoices.find(x => x.id === id);
    return i ? { fileName: i.fileName, docx: i.docx } : null;
  }
  async listInvoiceFiles(batchId: string) {
    return this.invoices.filter(x => x.batchId === batchId).map(i => ({ fileName: i.fileName, docx: i.docx }));
  }
  async deleteInvoice(id: number) {
    const before = this.invoices.length;
    this.invoices = this.invoices.filter(x => x.id !== id);
    return this.invoices.length < before;
  }
  async deleteAllInvoices() { const n = this.invoices.length; this.invoices = []; return n; }
  async listInvoiceNumbers(mode: InvoiceMode) { return this.invoices.filter(x => x.mode === mode).map(x => x.number); }
  walletDescriptions: WalletDescription[] = [];
  async listWalletDescriptions(kind: WalletDescription["kind"]) { return this.walletDescriptions.filter(d => d.kind === kind).map(d => ({ ...d })); }
  async saveWalletDescription(d: WalletDescription) {
    this.walletDescriptions = this.walletDescriptions.filter(x => !(x.kind === d.kind && x.wallet === d.wallet));
    this.walletDescriptions.push({ ...d });
  }
  descriptions: InvoiceDescription[] = [];
  private nextDescriptionId = 1;
  async listInvoiceDescriptions() { return this.descriptions.map(d => ({ ...d })); }
  async addInvoiceDescription(text: string) {
    const d = { id: this.nextDescriptionId++, text };
    this.descriptions.push(d);
    return { ...d };
  }
  async deleteInvoiceDescriptions(ids: number[] | null) {
    const before = this.descriptions.length;
    this.descriptions = ids ? this.descriptions.filter(d => !ids.includes(d.id)) : [];
    return before - this.descriptions.length;
  }
  walletLinks: WalletLink[] = [];
  async listWalletLinks(kind: WalletLink["kind"]) { return this.walletLinks.filter(l => l.kind === kind).map(l => ({ ...l })); }
  async deleteWalletLinks(kinds: WalletLink["kind"][], partyIds: number[], partyNames: string[]) {
    const names = new Set(partyNames.map(n => n.trim().toLowerCase()));
    const before = this.walletLinks.length;
    this.walletLinks = this.walletLinks.filter(l => !(kinds.includes(l.kind) && (partyIds.includes(l.partyId) || names.has(l.partyName.trim().toLowerCase()))));
    return before - this.walletLinks.length;
  }
  async saveWalletLink(link: WalletLink) {
    this.walletLinks = this.walletLinks.filter(l => !(l.kind === link.kind && l.wallet === link.wallet));
    this.walletLinks.push({ ...link });
  }

  async createAccount(a: Omit<AccountRecord, "id" | "createdAt">) {
    const rec = { ...a, id: ++this.seq, createdAt: Date.now() };
    this.accounts.push(rec);
    return { ...rec };
  }
  async listAccounts() { return this.accounts.map(a => ({ ...a })); }
  async getAccount(id: number) { const a = this.accounts.find(x => x.id === id); return a ? { ...a } : null; }
  async deleteAccount(id: number) { this.accounts = this.accounts.filter(a => a.id !== id); }

  async createBot(config: BotConfig, status: BotStatus) {
    const rec: BotRecord & { archived: boolean } = {
      id: ++this.seq, config: { ...config }, status, statusReason: null, entryFilledQty: "0",
      roundtrips: 0, realizedPnl: "0", squareoffPnl: "0", recoveryRtps: 0, recoveryPnl: "0", recoveryLots: [], fees: "0", lastPrice: null, fillCursor: Date.now(),
      createdAt: Date.now(), stoppedAt: null, archived: false,
    };
    this.bots.push(rec);
    const { archived: _a, ...bot } = rec;
    return { ...bot, config: { ...bot.config } };
  }
  async updateBot(id: number, patch: BotPatch) {
    const bot = this.bots.find(b => b.id === id);
    if (bot) Object.assign(bot, patch.recoveryLots ? { ...patch, recoveryLots: patch.recoveryLots.map(l => ({ ...l })) } : patch);
  }
  async archiveBot(id: number) {
    const bot = this.bots.find(b => b.id === id);
    if (bot) bot.archived = true;
  }
  async listBots() {
    return this.bots.filter(b => !b.archived).map(({ archived: _a, ...b }) => ({ ...b, config: { ...b.config } }));
  }

  async createOrder(o: Omit<OrderRecord, "id">) {
    const rec = { ...o, id: ++this.seq };
    this.orders.push(rec);
    return { ...rec };
  }
  async updateOrder(id: number, patch: OrderPatch) {
    const order = this.orders.find(o => o.id === id);
    if (order) Object.assign(order, patch);
  }
  async listOrders(botId: number, statuses: OrderStatus[]) {
    return this.orders.filter(o => o.botId === botId && statuses.includes(o.status)).map(o => ({ ...o }));
  }

  async insertFill(f: Omit<FillRecord, "id">) {
    if (this.fills.some(x => x.botId === f.botId && x.tradeId === f.tradeId)) return null;
    const rec = { ...f, id: ++this.seq };
    this.fills.push(rec);
    return { ...rec };
  }
  async recentFills(botId: number, limit: number) {
    return this.fills.filter(f => f.botId === botId).sort((a, b) => b.id - a.id).slice(0, limit).map(f => ({ ...f }));
  }
  async tradeHistory(botId: number, limit: number) {
    return (await this.recentFills(botId, limit)).map(f => {
      const o = this.orders.find(x => x.id === f.orderId);
      return { ...f, exchangeOrderId: o?.exchangeOrderId ?? null, refPrice: o?.refPrice ?? null };
    });
  }
  async fillTradeIds(botId: number, orderIds: number[]) {
    return this.fills.filter(f => f.botId === botId && orderIds.includes(f.orderId)).map(f => f.tradeId);
  }
  async fillAggregates(botId: number): Promise<FillAggregate[]> {
    const out: FillAggregate[] = [];
    for (const side of ["buy", "sell"] as const) {
      const rows = this.fills.filter(f => f.botId === botId && f.side === side);
      if (!rows.length) continue;
      out.push({
        side, count: rows.length,
        qty: rows.reduce((s, f) => s.plus(f.qty), new Decimal(0)).toFixed(),
        notional: rows.reduce((s, f) => s.plus(new Decimal(f.qty).times(f.price)), new Decimal(0)).toFixed(),
      });
    }
    return out;
  }

  async insertRoundtrip(r: RoundtripRecord) { this.roundtrips.push({ ...r }); }
  async recentRoundtrips(botId: number, limit: number) {
    return this.roundtrips.filter(r => r.botId === botId).slice(-limit).reverse().map(r => ({ ...r }));
  }
  baskets: BasketRecord[] = [];
  async createBasket(b: Omit<BasketRecord, "id">) {
    const rec = { ...b, id: ++this.seq };
    this.baskets.push(rec);
    return { ...rec };
  }
  async updateBasket(id: number, patch: BasketPatch) {
    const b = this.baskets.find(x => x.id === id);
    if (b) Object.assign(b, patch);
  }
  async listBaskets(botId: number, limit: number) {
    return this.baskets.filter(b => b.botId === botId).sort((a, b) => b.index - a.index).slice(0, limit).map(b => ({ ...b }));
  }
  async insertEvent(e: EventRecord) { this.events.push({ ...e }); }
  alerts: (AlertRecord & { deleted?: boolean })[] = [];
  agentium: AgentiumInvoice[] = [];
  private agentiumId = 0;
  async listAgentiumInvoices() { return this.agentium.map(r => ({ ...r })); }
  async addAgentiumInvoice(r: AgentiumInvoiceInput) {
    const now = Date.now();
    const row: AgentiumInvoice = { ...r, id: ++this.agentiumId, paid: false, paidAt: null, createdAt: now, updatedAt: now };
    this.agentium.push(row);
    return { ...row };
  }
  async updateAgentiumInvoice(id: number, patch: Pick<AgentiumInvoice, "date" | "amount" | "tokens" | "wallet">) {
    const row = this.agentium.find(r => r.id === id);
    if (!row) return null;
    Object.assign(row, patch, { updatedAt: Date.now() });
    return { ...row };
  }
  async setAgentiumPaid(id: number, paid: boolean) {
    const row = this.agentium.find(r => r.id === id);
    if (!row) return null;
    if (row.paid !== paid) Object.assign(row, { paid, paidAt: paid ? Date.now() : null, updatedAt: Date.now() });
    return { ...row };
  }
  async deleteAgentiumInvoice(id: number) {
    const n = this.agentium.length;
    this.agentium = this.agentium.filter(r => r.id !== id);
    return this.agentium.length < n;
  }
  agentiumFiles = new Map<string, AgentiumFile>();
  async getAgentiumFile(hash: string) { return this.agentiumFiles.get(hash) ?? null; }
  async saveAgentiumFile(hash: string, file: Omit<AgentiumFile, "createdAt">) {
    if (!this.agentiumFiles.has(hash)) this.agentiumFiles.set(hash, { ...file, createdAt: Date.now() });
  }
  async deleteAgentiumFile(hash: string) { this.agentiumFiles.delete(hash); }
  billingFiles = new Map<string, BillingFile>();
  async getBillingFile(name: string) { return this.billingFiles.get(name) ?? null; }
  async saveBillingFile(name: string, file: Omit<BillingFile, "updatedAt"> | null) {
    if (file) this.billingFiles.set(name, { ...file, updatedAt: Date.now() }); else this.billingFiles.delete(name);
  }
  settings = new Map<string, string>();
  async getSetting(name: string) { return this.settings.get(name) ?? null; }
  async setSetting(name: string, value: string | null) { if (value === null) this.settings.delete(name); else this.settings.set(name, value); }
  async createAlert(a: { exchange: AlertRecord["exchange"]; symbol: string; upper: string | null; lower: string | null }) {
    const rec = { ...a, id: ++this.seq, status: "watching" as const, triggeredAt: null, triggeredPrice: null, createdAt: Date.now() };
    this.alerts.push(rec);
    return { ...rec };
  }
  async listAlerts() { return this.alerts.filter(a => !a.deleted).map(({ deleted: _d, ...a }) => ({ ...a })).reverse(); }
  async updateAlert(id: number, patch: Partial<Pick<AlertRecord, "status" | "triggeredAt" | "triggeredPrice">>) {
    const a = this.alerts.find(x => x.id === id);
    if (a) Object.assign(a, patch);
  }
  async deleteAlert(id: number) {
    const a = this.alerts.find(x => x.id === id);
    if (a) a.deleted = true;
  }
  async recentEvents(botId: number, limit: number) {
    return this.events.filter(e => e.botId === botId).slice(-limit).reverse();
  }
}
