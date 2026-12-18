import type { RecoveryLot } from "../../shared/types";
import type { AgentiumInvoice } from "../../shared/agentium";
import type {
  DocLayout, InvoiceDescription, InvoiceHistoryRow, InvoiceMode, InvoiceParty, InvoicePartyKind, InvoiceWallet, WalletDescription, WalletLink,
} from "../../shared/invoices";
import type { BasketKind, BasketReason, BotConfig, Direction, BotStatus, ExchangeId, OrderRole, OrderStatus, Side } from "../../shared/types";

export interface AccountRecord {
  id: number;
  name: string;
  exchange: ExchangeId;
  publicKey: string;
  secretEnc: string;
  passphraseEnc: string | null;
  createdAt: number;
}

export interface BotRecord {
  id: number;
  config: BotConfig;
  status: BotStatus;
  statusReason: string | null;
  entryFilledQty: string;
  roundtrips: number;
  realizedPnl: string;
  /** basket-grid: total PnL of basket square-offs. */
  squareoffPnl: string;
  /** Recovery-grid: completed Recovery RTPs, their PnL (after fees) and the lots still open. */
  recoveryRtps: number;
  recoveryPnl: string;
  recoveryLots: RecoveryLot[];
  fees: string;
  lastPrice: string | null;
  /** Exchange fill-history cursor (ms) used to resume live bots after a restart. */
  fillCursor: number;
  createdAt: number;
  stoppedAt: number | null;
}

export type BotPatch = Partial<Omit<BotRecord, "id" | "config" | "createdAt">>;

export interface OrderRecord {
  id: number;
  botId: number;
  level: number;
  side: Side;
  role: OrderRole;
  price: string;
  qty: string;
  filledQty: string;
  avgFillPrice: string | null;
  status: OrderStatus;
  exchangeOrderId: string | null;
  clientId: string;
  parentOrderId: number | null;
  refPrice: string | null;
  error: string | null;
  createdAt: number;
  filledAt: number | null;
}

export type OrderPatch = Partial<Pick<OrderRecord,
  "filledQty" | "avgFillPrice" | "status" | "exchangeOrderId" | "error" | "filledAt">>;

export interface FillRecord {
  id: number;
  botId: number;
  orderId: number;
  tradeId: string;
  level: number;
  role: OrderRole;
  side: Side;
  price: string;
  qty: string;
  fee: string;
  time: number;
}

export interface RoundtripRecord {
  botId: number;
  level: number;
  entryOrderId: number;
  targetOrderId: number;
  entrySide: Side;
  entryPrice: string;
  exitPrice: string;
  qty: string;
  pnl: string;
  time: number;
}

/** One basket of a basket-grid bot (see BasketView). */
export interface BasketRecord {
  id: number;
  botId: number;
  index: number;
  status: "open" | "closing" | "closed";
  startPrice: string;
  startZone: string;
  endPrice: string | null;
  endZone: string | null;
  reason: BasketReason | null;
  roundtrips: number;
  rtpPnl: string;
  squareoffSide: Side | null;
  squareoffQty: string;
  squareoffPrice: string | null;
  squareoffPnl: string;
  /** Small leftover (< 0.5) the previous basket could not close, carried into this one. */
  carryInSide: Side | null;
  carryInQty: string;
  /** Price the carried leftover is valued from (the previous square-off price). */
  carryInPrice: string | null;
  trend: Direction | null;
  kind: BasketKind | null;
  /** Recovery-grid trade at this basket's close ("sending" while the order is in flight). */
  recoveryAction: "open" | "close" | "sending" | null;
  recoverySide: Side | null;
  recoveryQty: string;
  recoveryPrice: string | null;
  recoveryPnl: string | null;
  startedAt: number;
  closedAt: number | null;
}

export type BasketPatch = Partial<Omit<BasketRecord, "id" | "botId" | "index" | "startPrice" | "startZone" | "startedAt" | "carryInSide" | "carryInQty" | "carryInPrice" | "trend">>;

export interface EventRecord {
  botId: number | null;
  level: "info" | "warn" | "error";
  message: string;
  time: number;
}

export interface FillAggregate {
  side: Side;
  count: number;
  qty: string;
  notional: string;
}

export interface Store {
  readonly kind: "mysql" | "memory";
  init(): Promise<void>;
  close(): Promise<void>;

  createAccount(a: Omit<AccountRecord, "id" | "createdAt">): Promise<AccountRecord>;
  listAccounts(): Promise<AccountRecord[]>;
  getAccount(id: number): Promise<AccountRecord | null>;
  deleteAccount(id: number): Promise<void>;

  createBot(config: BotConfig, status: BotStatus): Promise<BotRecord>;
  updateBot(id: number, patch: BotPatch): Promise<void>;
  archiveBot(id: number): Promise<void>;
  /** Bots that have not been archived. */
  listBots(): Promise<BotRecord[]>;

  createOrder(o: Omit<OrderRecord, "id">): Promise<OrderRecord>;
  updateOrder(id: number, patch: OrderPatch): Promise<void>;
  listOrders(botId: number, statuses: OrderStatus[]): Promise<OrderRecord[]>;

  /** Returns null when this trade was already recorded for the bot. */
  insertFill(f: Omit<FillRecord, "id">): Promise<FillRecord | null>;
  recentFills(botId: number, limit: number): Promise<FillRecord[]>;
  /** Fills newest first, with the exchange order id and (for targets) the entry fill price. */
  tradeHistory(botId: number, limit: number): Promise<(FillRecord & { exchangeOrderId: string | null; refPrice: string | null })[]>;
  fillTradeIds(botId: number, orderIds: number[]): Promise<string[]>;
  fillAggregates(botId: number): Promise<FillAggregate[]>;

  insertRoundtrip(r: RoundtripRecord): Promise<void>;
  recentRoundtrips(botId: number, limit: number): Promise<RoundtripRecord[]>;
  createBasket(b: Omit<BasketRecord, "id">): Promise<BasketRecord>;
  updateBasket(id: number, patch: BasketPatch): Promise<void>;
  /** Baskets of a bot, newest first. */
  listBaskets(botId: number, limit: number): Promise<BasketRecord[]>;
  insertEvent(e: EventRecord): Promise<void>;
  recentEvents(botId: number, limit: number): Promise<EventRecord[]>;

  createAlert(a: { exchange: ExchangeId; symbol: string; upper: string | null; lower: string | null }): Promise<AlertRecord>;
  listAlerts(): Promise<AlertRecord[]>;
  updateAlert(id: number, patch: Partial<Pick<AlertRecord, "status" | "triggeredAt" | "triggeredPrice">>): Promise<void>;
  deleteAlert(id: number): Promise<void>;

  /** Small app settings (e.g. Telegram); secret values are stored encrypted by the caller. */
  getSetting(name: string): Promise<string | null>;
  setSetting(name: string, value: string | null): Promise<void>;

  // Invoices
  listInvoiceParties(kind: InvoicePartyKind): Promise<InvoiceParty[]>;
  getInvoiceParty(id: number): Promise<InvoiceParty | null>;
  /** Creates (no id) or updates a party; logo / prefix undefined keep the current value. */
  saveInvoiceParty(p: { id?: number; kind: InvoicePartyKind; name: string; address: string; contact: string; logo?: string | null; prefix?: string; layout?: DocLayout }): Promise<InvoiceParty>;
  deleteInvoiceParty(id: number): Promise<void>;
  /** Letterhead .docx of an Our Company profile (Classic invoices are filled into it). */
  listLetterheads(): Promise<{ partyId: number; fileName: string }[]>;
  getLetterhead(partyId: number): Promise<{ fileName: string; docx: Buffer } | null>;
  /** null removes it. */
  saveLetterhead(partyId: number, file: { fileName: string; docx: Buffer } | null): Promise<void>;
  listInvoiceWallets(): Promise<InvoiceWallet[]>;
  /** partyId: the Our Company owning the wallet (null = none; left out = unchanged on update, none on insert). */
  saveInvoiceWallet(w: { id?: number; label: string; address: string; partyId?: number | null }): Promise<InvoiceWallet>;
  deleteInvoiceWallet(id: number): Promise<void>;
  insertInvoice(i: Omit<InvoiceHistoryRow, "id" | "createdAt"> & { docx: Buffer }): Promise<InvoiceHistoryRow>;
  /** Newest first. */
  listInvoices(limit: number): Promise<InvoiceHistoryRow[]>;
  getInvoiceFile(id: number): Promise<{ fileName: string; docx: Buffer } | null>;
  listInvoiceFiles(batchId: string): Promise<{ fileName: string; docx: Buffer }[]>;
  /** Deletes one generated document (history row and its file). Returns false when it did not exist. */
  deleteInvoice(id: number): Promise<boolean>;
  /** Deletes every generated document. Returns how many. */
  deleteAllInvoices(): Promise<number>;
  /** Every document number issued in one mode (for the shortcut counters). */
  listInvoiceNumbers(mode: InvoiceMode): Promise<string[]>;
  listWalletLinks(kind: WalletLink["kind"]): Promise<WalletLink[]>;
  listWalletDescriptions(kind: WalletDescription["kind"]): Promise<WalletDescription[]>;
  /** Creates or replaces the description of (kind, wallet). */
  saveWalletDescription(d: WalletDescription): Promise<void>;
  /** Saved descriptions for invoice lines 2+, oldest first. */
  listInvoiceDescriptions(): Promise<InvoiceDescription[]>;
  /** Adds one description (the caller skips ones already saved). */
  addInvoiceDescription(text: string): Promise<InvoiceDescription>;
  /** Deletes the given descriptions (all of them when ids is null). Returns how many. */
  deleteInvoiceDescriptions(ids: number[] | null): Promise<number>;
  /** Creates or replaces the link of (kind, wallet). */
  saveWalletLink(link: WalletLink): Promise<void>;

  // Agentium: invoices issued to the three client companies.
  listAgentiumInvoices(): Promise<AgentiumInvoice[]>;
  addAgentiumInvoice(r: AgentiumInvoiceInput): Promise<AgentiumInvoice>;
  /** Changes date / amount / tokens of one invoice; null when there is no such invoice. */
  updateAgentiumInvoice(id: number, patch: Pick<AgentiumInvoice, "date" | "amount" | "tokens" | "wallet">): Promise<AgentiumInvoice | null>;
  deleteAgentiumInvoice(id: number): Promise<boolean>;
  setAgentiumPaid(id: number, paid: boolean): Promise<AgentiumInvoice | null>;
  /** Original uploaded invoice files, one per SHA-256 (rows of the same file share it). */
  getAgentiumFile(hash: string): Promise<AgentiumFile | null>;
  saveAgentiumFile(hash: string, file: Omit<AgentiumFile, "createdAt">): Promise<void>;
  deleteAgentiumFile(hash: string): Promise<void>;

  // Billing: uploaded files by name ("layout" image, "items" list as JSON). null removes one.
  getBillingFile(name: string): Promise<BillingFile | null>;
  saveBillingFile(name: string, file: Omit<BillingFile, "updatedAt"> | null): Promise<void>;
  /** Deletes the links of the given kinds that point at these profiles (by id, or by name). Returns how many. */
  deleteWalletLinks(kinds: WalletLink["kind"][], partyIds: number[], partyNames: string[]): Promise<number>;
}

export interface AgentiumFile { fileName: string; mime: string; data: Buffer; createdAt: number }
/** New invoices are always saved unpaid. */
export type AgentiumInvoiceInput = Omit<AgentiumInvoice, "id" | "createdAt" | "updatedAt" | "paid" | "paidAt">;

export interface BillingFile { fileName: string; mime: string; data: Buffer; updatedAt: number }

export interface AlertRecord {
  id: number;
  exchange: ExchangeId;
  symbol: string;
  upper: string | null;
  lower: string | null;
  status: "watching" | "triggered_upper" | "triggered_lower";
  triggeredAt: number | null;
  triggeredPrice: string | null;
  createdAt: number;
}
