import Decimal from "decimal.js";
import type { BotConfig, BotStatus, OrderStatus } from "../../shared/types";
import type {
  AccountRecord, AlertRecord, BasketPatch, BasketRecord, BotPatch, BotRecord, EventRecord, FillAggregate, FillRecord,
  OrderPatch, OrderRecord, RoundtripRecord, Store,
} from "./types";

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
