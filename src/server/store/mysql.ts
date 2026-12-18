import Decimal from "decimal.js";
import mysql, { type Pool, type RowDataPacket, type ResultSetHeader } from "mysql2/promise";
import type { BotConfig, BotStatus, OrderStatus, RecoveryLot } from "../../shared/types";
import { isDocLayout } from "../../shared/invoices";
import type { DocLayout, InvoiceHistoryRow, InvoiceMode, InvoiceParty, InvoicePartyKind, WalletDescription, WalletLink } from "../../shared/invoices";
import type {
  AccountRecord, AgentiumFile, AgentiumInvoiceInput, AlertRecord, BasketPatch, BillingFile, BasketRecord, BotPatch, BotRecord, EventRecord, FillAggregate, FillRecord,
  OrderPatch, OrderRecord, RoundtripRecord, Store,
} from "./types";
import type { AgentiumInvoice } from "../../shared/agentium";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS accounts (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    exchange VARCHAR(40) NOT NULL,
    public_key VARCHAR(255) NOT NULL,
    secret_enc TEXT NOT NULL,
    passphrase_enc TEXT NULL,
    created_at DATETIME(3) NOT NULL,
    deleted_at DATETIME(3) NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS bots (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    exchange VARCHAR(40) NOT NULL,
    mode VARCHAR(10) NOT NULL,
    account_id INT UNSIGNED NULL,
    symbol VARCHAR(40) NOT NULL,
    spread DECIMAL(38,18) NOT NULL,
    target_spread DECIMAL(38,18) NOT NULL,
    steps INT NOT NULL,
    step_qty DECIMAL(38,18) NOT NULL,
    mm_qty DECIMAL(38,18) NOT NULL,
    upper_limit DECIMAL(38,18) NOT NULL,
    lower_limit DECIMAL(38,18) NOT NULL,
    entry_price DECIMAL(38,18) NOT NULL,
    status VARCHAR(32) NOT NULL,
    status_reason VARCHAR(500) NULL,
    entry_filled_qty DECIMAL(38,18) NOT NULL DEFAULT 0,
    roundtrips INT NOT NULL DEFAULT 0,
    realized_pnl DECIMAL(38,18) NOT NULL DEFAULT 0,
    fees DECIMAL(38,18) NOT NULL DEFAULT 0,
    last_price DECIMAL(38,18) NULL,
    fill_cursor BIGINT NOT NULL,
    created_at DATETIME(3) NOT NULL,
    stopped_at DATETIME(3) NULL,
    archived_at DATETIME(3) NULL,
    INDEX idx_bots_archived (archived_at)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS orders (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bot_id INT UNSIGNED NOT NULL,
    level INT NOT NULL,
    side VARCHAR(4) NOT NULL,
    role VARCHAR(10) NOT NULL,
    price DECIMAL(38,18) NOT NULL,
    qty DECIMAL(38,18) NOT NULL,
    filled_qty DECIMAL(38,18) NOT NULL DEFAULT 0,
    avg_fill_price DECIMAL(38,18) NULL,
    status VARCHAR(10) NOT NULL,
    exchange_order_id VARCHAR(80) NULL,
    client_id VARCHAR(80) NOT NULL,
    parent_order_id BIGINT UNSIGNED NULL,
    ref_price DECIMAL(38,18) NULL,
    error VARCHAR(500) NULL,
    created_at DATETIME(3) NOT NULL,
    filled_at DATETIME(3) NULL,
    INDEX idx_orders_bot_status (bot_id, status)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS fills (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bot_id INT UNSIGNED NOT NULL,
    order_id BIGINT UNSIGNED NOT NULL,
    trade_id VARCHAR(100) NOT NULL,
    level INT NOT NULL,
    role VARCHAR(10) NOT NULL,
    side VARCHAR(4) NOT NULL,
    price DECIMAL(38,18) NOT NULL,
    qty DECIMAL(38,18) NOT NULL,
    fee DECIMAL(38,18) NOT NULL DEFAULT 0,
    filled_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_fills_trade (bot_id, trade_id),
    INDEX idx_fills_order (order_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS roundtrips (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bot_id INT UNSIGNED NOT NULL,
    level INT NOT NULL,
    entry_order_id BIGINT UNSIGNED NOT NULL,
    target_order_id BIGINT UNSIGNED NOT NULL,
    entry_side VARCHAR(4) NOT NULL,
    entry_price DECIMAL(38,18) NOT NULL,
    exit_price DECIMAL(38,18) NOT NULL,
    qty DECIMAL(38,18) NOT NULL,
    pnl DECIMAL(38,18) NOT NULL,
    completed_at DATETIME(3) NOT NULL,
    INDEX idx_roundtrips_bot (bot_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS events (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bot_id INT UNSIGNED NULL,
    level VARCHAR(5) NOT NULL,
    message VARCHAR(1000) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    INDEX idx_events_bot (bot_id, id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS price_alerts (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    exchange VARCHAR(40) NOT NULL,
    symbol VARCHAR(60) NOT NULL,
    upper_price DECIMAL(38,18) NULL,
    lower_price DECIMAL(38,18) NULL,
    status VARCHAR(20) NOT NULL,
    triggered_at DATETIME(3) NULL,
    triggered_price DECIMAL(38,18) NULL,
    created_at DATETIME(3) NOT NULL,
    deleted_at DATETIME(3) NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS baskets (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    bot_id INT UNSIGNED NOT NULL,
    idx INT NOT NULL,
    status VARCHAR(10) NOT NULL,
    start_price DECIMAL(38,18) NOT NULL,
    start_zone VARCHAR(20) NOT NULL,
    end_price DECIMAL(38,18) NULL,
    end_zone VARCHAR(20) NULL,
    reason VARCHAR(20) NULL,
    roundtrips INT NOT NULL DEFAULT 0,
    rtp_pnl DECIMAL(38,18) NOT NULL DEFAULT 0,
    squareoff_side VARCHAR(4) NULL,
    squareoff_qty DECIMAL(38,18) NOT NULL DEFAULT 0,
    squareoff_price DECIMAL(38,18) NULL,
    squareoff_pnl DECIMAL(38,18) NOT NULL DEFAULT 0,
    started_at DATETIME(3) NOT NULL,
    closed_at DATETIME(3) NULL,
    UNIQUE KEY uq_baskets_bot_idx (bot_id, idx)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS invoice_parties (
    id INT AUTO_INCREMENT PRIMARY KEY,
    kind VARCHAR(10) NOT NULL,
    name VARCHAR(200) NOT NULL,
    address VARCHAR(500) NOT NULL DEFAULT '',
    contact VARCHAR(200) NOT NULL DEFAULT '',
    logo MEDIUMTEXT NULL,
    created_at DATETIME(3) NOT NULL,
    deleted_at DATETIME(3) NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS invoice_wallets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    label VARCHAR(40) NOT NULL,
    address VARCHAR(200) NOT NULL,
    created_at DATETIME(3) NOT NULL,
    deleted_at DATETIME(3) NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS invoices (
    id INT AUTO_INCREMENT PRIMARY KEY,
    mode VARCHAR(4) NOT NULL,
    batch_id VARCHAR(40) NOT NULL,
    number VARCHAR(80) NOT NULL,
    invoice_date VARCHAR(10) NOT NULL,
    issuer VARCHAR(200) NOT NULL,
    bill_to VARCHAR(200) NOT NULL,
    description VARCHAR(500) NOT NULL,
    total DECIMAL(38,8) NOT NULL,
    file_name VARCHAR(200) NOT NULL,
    docx LONGBLOB NOT NULL,
    created_at DATETIME(3) NOT NULL,
    KEY idx_invoices_batch (batch_id)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS invoice_wallet_links (
    id INT AUTO_INCREMENT PRIMARY KEY,
    kind VARCHAR(10) NOT NULL,
    wallet VARCHAR(200) NOT NULL,
    party_id INT NOT NULL,
    party_name VARCHAR(200) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_wallet_links (kind, wallet)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS invoice_wallet_descriptions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    kind VARCHAR(10) NOT NULL,
    wallet VARCHAR(200) NOT NULL,
    text VARCHAR(500) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    UNIQUE KEY uq_wallet_descriptions (kind, wallet)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS invoice_descriptions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    text VARCHAR(500) NOT NULL,
    created_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS invoice_letterheads (
    party_id INT PRIMARY KEY,
    file_name VARCHAR(200) NOT NULL,
    docx LONGBLOB NOT NULL,
    updated_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS agentium_invoices (
    id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    company VARCHAR(20) NOT NULL,
    invoice_date DATE NULL,
    amount DECIMAL(24,6) NULL,
    tokens DECIMAL(30,6) NULL,
    source_file VARCHAR(200) NULL,
    file_hash CHAR(64) NULL,
    created_at DATETIME(3) NOT NULL,
    updated_at DATETIME(3) NOT NULL,
    KEY idx_agentium_company_date (company, invoice_date),
    KEY idx_agentium_hash (file_hash)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS agentium_files (
    hash CHAR(64) PRIMARY KEY,
    file_name VARCHAR(200) NOT NULL,
    mime VARCHAR(100) NOT NULL,
    data LONGBLOB NOT NULL,
    created_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS billing_files (
    name VARCHAR(40) PRIMARY KEY,
    file_name VARCHAR(200) NOT NULL,
    mime VARCHAR(100) NOT NULL,
    data LONGBLOB NOT NULL,
    updated_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS app_settings (
    name VARCHAR(100) PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME(3) NOT NULL
  ) ENGINE=InnoDB`,
];

/** Columns added after the first release; created on start-up when missing. */
const ADDED_COLUMNS: { table: string; column: string; ddl: string }[] = [
  { table: "agentium_invoices", column: "wallet", ddl: "VARCHAR(120) NULL" },
  { table: "agentium_invoices", column: "paid", ddl: "TINYINT(1) NOT NULL DEFAULT 0" },
  { table: "agentium_invoices", column: "paid_at", ddl: "DATETIME(3) NULL" },
  { table: "bots", column: "grid_model", ddl: "VARCHAR(20) NOT NULL DEFAULT 'step-grid'" },
  { table: "invoice_parties", column: "prefix", ddl: "VARCHAR(20) NOT NULL DEFAULT ''" },
  { table: "invoice_parties", column: "layout", ddl: "VARCHAR(20) NOT NULL DEFAULT 'classic'" },
  { table: "invoice_wallets", column: "party_id", ddl: "INT NULL" },
  { table: "bots", column: "total_distance", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "basket_distance", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "squareoff_pnl", ddl: "DECIMAL(38,18) NOT NULL DEFAULT 0" },
  { table: "baskets", column: "carry_in_side", ddl: "VARCHAR(4) NULL" },
  { table: "baskets", column: "carry_in_qty", ddl: "DECIMAL(38,18) NOT NULL DEFAULT 0" },
  { table: "baskets", column: "carry_in_price", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "favour_spread", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "favour_target_spread", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "favour_qty", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "unfavour_spread", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "unfavour_target_spread", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "unfavour_qty", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "favour_step_qty", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "unfavour_step_qty", ddl: "DECIMAL(38,18) NULL" },
  { table: "baskets", column: "trend", ddl: "VARCHAR(4) NULL" },
  { table: "baskets", column: "kind", ddl: "VARCHAR(10) NULL" },
  { table: "bots", column: "recovery_qty", ddl: "DECIMAL(38,18) NULL" },
  { table: "bots", column: "max_recovery_lots", ddl: "INT NULL" },
  { table: "bots", column: "recovery_rtps", ddl: "INT NOT NULL DEFAULT 0" },
  { table: "bots", column: "recovery_pnl", ddl: "DECIMAL(38,18) NOT NULL DEFAULT 0" },
  { table: "bots", column: "recovery_lots", ddl: "TEXT NULL" },
  { table: "baskets", column: "recovery_action", ddl: "VARCHAR(8) NULL" },
  { table: "baskets", column: "recovery_side", ddl: "VARCHAR(4) NULL" },
  { table: "baskets", column: "recovery_qty", ddl: "DECIMAL(38,18) NOT NULL DEFAULT 0" },
  { table: "baskets", column: "recovery_price", ddl: "DECIMAL(38,18) NULL" },
  { table: "baskets", column: "recovery_pnl", ddl: "DECIMAL(38,18) NULL" },
];

type Row = RowDataPacket & Record<string, unknown>;
const dec = (v: unknown): string => new Decimal(String(v)).toFixed();
const decOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : dec(v));
const ms = (v: unknown): number => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());
const msOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : ms(v));
const date = (v: number | null | undefined) => (v === null || v === undefined ? null : new Date(v));

function botFromRow(r: Row): BotRecord {
  const config: BotConfig = {
    name: String(r.name), exchange: r.exchange as BotConfig["exchange"], mode: r.mode as BotConfig["mode"],
    accountId: r.account_id === null ? null : Number(r.account_id), symbol: String(r.symbol),
    spread: dec(r.spread), targetSpread: dec(r.target_spread), steps: Number(r.steps),
    stepQty: dec(r.step_qty), mmQty: dec(r.mm_qty), upperLimit: dec(r.upper_limit),
    lowerLimit: dec(r.lower_limit), entryPrice: dec(r.entry_price),
    gridModel: (r.grid_model ?? "step-grid") as BotConfig["gridModel"],
    totalDistance: decOrNull(r.total_distance), basketDistance: decOrNull(r.basket_distance),
    favourSpread: decOrNull(r.favour_spread), favourTargetSpread: decOrNull(r.favour_target_spread), favourQty: decOrNull(r.favour_qty),
    unfavourSpread: decOrNull(r.unfavour_spread), unfavourTargetSpread: decOrNull(r.unfavour_target_spread), unfavourQty: decOrNull(r.unfavour_qty),
    favourStepQty: decOrNull(r.favour_step_qty), unfavourStepQty: decOrNull(r.unfavour_step_qty),
    recoveryQty: decOrNull(r.recovery_qty),
    maxRecoveryLots: r.max_recovery_lots === null || r.max_recovery_lots === undefined ? null : Number(r.max_recovery_lots),
  };
  return {
    id: Number(r.id), config, status: r.status as BotStatus,
    statusReason: r.status_reason === null ? null : String(r.status_reason),
    entryFilledQty: dec(r.entry_filled_qty), roundtrips: Number(r.roundtrips),
    realizedPnl: dec(r.realized_pnl), squareoffPnl: dec(r.squareoff_pnl ?? 0), fees: dec(r.fees),
    recoveryRtps: Number(r.recovery_rtps ?? 0), recoveryPnl: dec(r.recovery_pnl ?? 0),
    recoveryLots: r.recovery_lots ? JSON.parse(String(r.recovery_lots)) as RecoveryLot[] : [], lastPrice: decOrNull(r.last_price),
    fillCursor: Number(r.fill_cursor), createdAt: ms(r.created_at), stoppedAt: msOrNull(r.stopped_at),
  };
}

function orderFromRow(r: Row): OrderRecord {
  return {
    id: Number(r.id), botId: Number(r.bot_id), level: Number(r.level), side: r.side as OrderRecord["side"],
    role: r.role as OrderRecord["role"], price: dec(r.price), qty: dec(r.qty), filledQty: dec(r.filled_qty),
    avgFillPrice: decOrNull(r.avg_fill_price), status: r.status as OrderStatus,
    exchangeOrderId: r.exchange_order_id === null ? null : String(r.exchange_order_id),
    clientId: String(r.client_id), parentOrderId: r.parent_order_id === null ? null : Number(r.parent_order_id),
    refPrice: decOrNull(r.ref_price), error: r.error === null ? null : String(r.error),
    createdAt: ms(r.created_at), filledAt: msOrNull(r.filled_at),
  };
}

function fillFromRow(r: Row): FillRecord {
  return {
    id: Number(r.id), botId: Number(r.bot_id), orderId: Number(r.order_id), tradeId: String(r.trade_id),
    level: Number(r.level), role: r.role as FillRecord["role"], side: r.side as FillRecord["side"],
    price: dec(r.price), qty: dec(r.qty), fee: dec(r.fee), time: ms(r.filled_at),
  };
}

const BOT_COLUMNS: Record<keyof BotPatch, string> = {
  status: "status", statusReason: "status_reason", entryFilledQty: "entry_filled_qty",
  roundtrips: "roundtrips", realizedPnl: "realized_pnl", squareoffPnl: "squareoff_pnl", fees: "fees", lastPrice: "last_price",
  fillCursor: "fill_cursor", stoppedAt: "stopped_at",
  recoveryRtps: "recovery_rtps", recoveryPnl: "recovery_pnl", recoveryLots: "recovery_lots",
};
const BASKET_COLUMNS: Record<keyof BasketPatch, string> = {
  status: "status", endPrice: "end_price", endZone: "end_zone", reason: "reason", roundtrips: "roundtrips",
  rtpPnl: "rtp_pnl", squareoffSide: "squareoff_side", squareoffQty: "squareoff_qty", squareoffPrice: "squareoff_price",
  squareoffPnl: "squareoff_pnl", closedAt: "closed_at", kind: "kind",
  recoveryAction: "recovery_action", recoverySide: "recovery_side", recoveryQty: "recovery_qty",
  recoveryPrice: "recovery_price", recoveryPnl: "recovery_pnl",
};

function basketFromRow(r: Row): BasketRecord {
  return {
    id: Number(r.id), botId: Number(r.bot_id), index: Number(r.idx), status: r.status as BasketRecord["status"],
    startPrice: dec(r.start_price), startZone: String(r.start_zone), endPrice: decOrNull(r.end_price),
    endZone: r.end_zone === null ? null : String(r.end_zone), reason: (r.reason ?? null) as BasketRecord["reason"],
    roundtrips: Number(r.roundtrips), rtpPnl: dec(r.rtp_pnl),
    squareoffSide: (r.squareoff_side ?? null) as BasketRecord["squareoffSide"], squareoffQty: dec(r.squareoff_qty),
    squareoffPrice: decOrNull(r.squareoff_price), squareoffPnl: dec(r.squareoff_pnl),
    carryInSide: (r.carry_in_side ?? null) as BasketRecord["carryInSide"], carryInQty: dec(r.carry_in_qty ?? 0),
    carryInPrice: decOrNull(r.carry_in_price),
    trend: (r.trend ?? null) as BasketRecord["trend"], kind: (r.kind ?? null) as BasketRecord["kind"],
    recoveryAction: (r.recovery_action ?? null) as BasketRecord["recoveryAction"],
    recoverySide: (r.recovery_side ?? null) as BasketRecord["recoverySide"], recoveryQty: dec(r.recovery_qty ?? 0),
    recoveryPrice: decOrNull(r.recovery_price), recoveryPnl: decOrNull(r.recovery_pnl),
    startedAt: ms(r.started_at), closedAt: msOrNull(r.closed_at),
  };
}
const ORDER_COLUMNS: Record<keyof OrderPatch, string> = {
  filledQty: "filled_qty", avgFillPrice: "avg_fill_price", status: "status",
  exchangeOrderId: "exchange_order_id", error: "error", filledAt: "filled_at",
};

function patchSql<T extends object>(patch: T, columns: Record<string, string>) {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const column = columns[key];
    if (!column) throw new Error(`Unknown column for ${key}`);
    sets.push(`${column} = ?`);
    values.push(key === "stoppedAt" || key === "filledAt" || key === "closedAt" ? date(value as number | null) : value);
  }
  return { sets, values };
}

export class MysqlStore implements Store {
  readonly kind = "mysql" as const;
  private pool: Pool;

  constructor(opts: { host: string; port: number; user: string; password: string; database: string }) {
    this.pool = mysql.createPool({
      ...opts, connectionLimit: 8, timezone: "Z", supportBigNumbers: true, bigNumberStrings: false,
      decimalNumbers: false,
    });
  }

  async init() {
    for (const sql of SCHEMA) await this.pool.query(sql);
    const [cols] = await this.pool.query<Row[]>(
      "SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()");
    const have = new Set(cols.map(r => `${String(r.t)}.${String(r.c)}`));
    for (const a of ADDED_COLUMNS) {
      if (!have.has(`${a.table}.${a.column}`)) await this.pool.query(`ALTER TABLE ${a.table} ADD COLUMN ${a.column} ${a.ddl}`);
    }
  }
  async close() { await this.pool.end(); }

  async createAccount(a: Omit<AccountRecord, "id" | "createdAt">) {
    const now = Date.now();
    const [res] = await this.pool.execute<ResultSetHeader>(
      "INSERT INTO accounts (name, exchange, public_key, secret_enc, passphrase_enc, created_at) VALUES (?,?,?,?,?,?)",
      [a.name, a.exchange, a.publicKey, a.secretEnc, a.passphraseEnc, new Date(now)]);
    return { ...a, id: res.insertId, createdAt: now };
  }
  async listAccounts() {
    const [rows] = await this.pool.query<Row[]>("SELECT * FROM accounts WHERE deleted_at IS NULL ORDER BY id");
    return rows.map(r => this.accountFromRow(r));
  }
  async getAccount(id: number) {
    const [rows] = await this.pool.execute<Row[]>("SELECT * FROM accounts WHERE id = ? AND deleted_at IS NULL", [id]);
    return rows[0] ? this.accountFromRow(rows[0]) : null;
  }
  async deleteAccount(id: number) {
    // Soft delete keeps history readable; the encrypted secret is wiped.
    await this.pool.execute("UPDATE accounts SET deleted_at = ?, secret_enc = '', passphrase_enc = NULL WHERE id = ?",
      [new Date(), id]);
  }
  private accountFromRow(r: Row): AccountRecord {
    return {
      id: Number(r.id), name: String(r.name), exchange: r.exchange as AccountRecord["exchange"],
      publicKey: String(r.public_key), secretEnc: String(r.secret_enc),
      passphraseEnc: r.passphrase_enc === null ? null : String(r.passphrase_enc), createdAt: ms(r.created_at),
    };
  }

  async createBot(c: BotConfig, status: BotStatus) {
    const now = Date.now();
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO bots (name, exchange, mode, account_id, symbol, spread, target_spread, steps, step_qty, mm_qty,
        upper_limit, lower_limit, entry_price, grid_model, total_distance, basket_distance,
        favour_spread, favour_target_spread, favour_qty, unfavour_spread, unfavour_target_spread, unfavour_qty,
        favour_step_qty, unfavour_step_qty, recovery_qty, max_recovery_lots, status, fill_cursor, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [c.name, c.exchange, c.mode, c.accountId, c.symbol, c.spread, c.targetSpread, c.steps, c.stepQty, c.mmQty,
        c.upperLimit, c.lowerLimit, c.entryPrice, c.gridModel ?? "step-grid", c.totalDistance ?? null, c.basketDistance ?? null,
        c.favourSpread ?? null, c.favourTargetSpread ?? null, c.favourQty ?? null,
        c.unfavourSpread ?? null, c.unfavourTargetSpread ?? null, c.unfavourQty ?? null,
        c.favourStepQty ?? null, c.unfavourStepQty ?? null, c.recoveryQty ?? null, c.maxRecoveryLots ?? null,
        status, now, new Date(now)]);
    const [rows] = await this.pool.execute<Row[]>("SELECT * FROM bots WHERE id = ?", [res.insertId]);
    return botFromRow(rows[0]);
  }
  async updateBot(id: number, patch: BotPatch) {
    const row = patch.recoveryLots ? { ...patch, recoveryLots: JSON.stringify(patch.recoveryLots) } : patch;
    const { sets, values } = patchSql(row, BOT_COLUMNS);
    if (!sets.length) return;
    await this.pool.execute(`UPDATE bots SET ${sets.join(", ")} WHERE id = ?`, [...values, id] as never[]);
  }
  async archiveBot(id: number) {
    await this.pool.execute("UPDATE bots SET archived_at = ? WHERE id = ?", [new Date(), id]);
  }
  async listBots() {
    const [rows] = await this.pool.query<Row[]>("SELECT * FROM bots WHERE archived_at IS NULL ORDER BY id");
    return rows.map(botFromRow);
  }

  async createOrder(o: Omit<OrderRecord, "id">) {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO orders (bot_id, level, side, role, price, qty, filled_qty, avg_fill_price, status,
        exchange_order_id, client_id, parent_order_id, ref_price, error, created_at, filled_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [o.botId, o.level, o.side, o.role, o.price, o.qty, o.filledQty, o.avgFillPrice, o.status,
        o.exchangeOrderId, o.clientId, o.parentOrderId, o.refPrice, o.error, new Date(o.createdAt), date(o.filledAt)]);
    return { ...o, id: res.insertId };
  }
  async updateOrder(id: number, patch: OrderPatch) {
    const { sets, values } = patchSql(patch, ORDER_COLUMNS);
    if (!sets.length) return;
    await this.pool.execute(`UPDATE orders SET ${sets.join(", ")} WHERE id = ?`, [...values, id] as never[]);
  }
  async listOrders(botId: number, statuses: OrderStatus[]) {
    if (!statuses.length) return [];
    const [rows] = await this.pool.query<Row[]>(
      `SELECT * FROM orders WHERE bot_id = ? AND status IN (?) ORDER BY id`, [botId, statuses]);
    return rows.map(orderFromRow);
  }

  async insertFill(f: Omit<FillRecord, "id">) {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT IGNORE INTO fills (bot_id, order_id, trade_id, level, role, side, price, qty, fee, filled_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [f.botId, f.orderId, f.tradeId, f.level, f.role, f.side, f.price, f.qty, f.fee, new Date(f.time)]);
    return res.affectedRows === 0 ? null : { ...f, id: res.insertId };
  }
  async recentFills(botId: number, limit: number) {
    const [rows] = await this.pool.query<Row[]>(
      "SELECT * FROM fills WHERE bot_id = ? ORDER BY id DESC LIMIT ?", [botId, limit]);
    return rows.map(fillFromRow);
  }
  async tradeHistory(botId: number, limit: number) {
    const [rows] = await this.pool.query<Row[]>(
      `SELECT f.*, o.exchange_order_id AS o_exchange_order_id, o.ref_price AS o_ref_price
       FROM fills f LEFT JOIN orders o ON o.id = f.order_id
       WHERE f.bot_id = ? ORDER BY f.filled_at DESC, f.id DESC LIMIT ?`, [botId, limit]);
    return rows.map(r => ({
      ...fillFromRow(r),
      exchangeOrderId: r.o_exchange_order_id === null ? null : String(r.o_exchange_order_id),
      refPrice: decOrNull(r.o_ref_price),
    }));
  }
  async fillTradeIds(botId: number, orderIds: number[]) {
    if (!orderIds.length) return [];
    const [rows] = await this.pool.query<Row[]>(
      "SELECT trade_id FROM fills WHERE bot_id = ? AND order_id IN (?)", [botId, orderIds]);
    return rows.map(r => String(r.trade_id));
  }
  async fillAggregates(botId: number): Promise<FillAggregate[]> {
    const [rows] = await this.pool.query<Row[]>(
      `SELECT side, COUNT(*) AS cnt, SUM(qty) AS qty, SUM(qty * price) AS notional
       FROM fills WHERE bot_id = ? GROUP BY side`, [botId]);
    return rows.map(r => ({ side: r.side as "buy" | "sell", count: Number(r.cnt), qty: dec(r.qty), notional: dec(r.notional) }));
  }

  async insertRoundtrip(r: RoundtripRecord) {
    await this.pool.execute(
      `INSERT INTO roundtrips (bot_id, level, entry_order_id, target_order_id, entry_side, entry_price, exit_price,
        qty, pnl, completed_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [r.botId, r.level, r.entryOrderId, r.targetOrderId, r.entrySide, r.entryPrice, r.exitPrice, r.qty, r.pnl,
        new Date(r.time)]);
  }
  async recentRoundtrips(botId: number, limit: number) {
    const [rows] = await this.pool.query<Row[]>(
      "SELECT * FROM roundtrips WHERE bot_id = ? ORDER BY id DESC LIMIT ?", [botId, limit]);
    return rows.map(r => ({
      botId: Number(r.bot_id), level: Number(r.level), entryOrderId: Number(r.entry_order_id),
      targetOrderId: Number(r.target_order_id), entrySide: r.entry_side as RoundtripRecord["entrySide"],
      entryPrice: dec(r.entry_price), exitPrice: dec(r.exit_price), qty: dec(r.qty), pnl: dec(r.pnl),
      time: ms(r.completed_at),
    }));
  }
  async createBasket(b: Omit<BasketRecord, "id">) {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT INTO baskets (bot_id, idx, status, start_price, start_zone, end_price, end_zone, reason, roundtrips, rtp_pnl,
        squareoff_side, squareoff_qty, squareoff_price, squareoff_pnl, carry_in_side, carry_in_qty, carry_in_price, trend, kind,
        recovery_action, recovery_side, recovery_qty, recovery_price, recovery_pnl, started_at, closed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [b.botId, b.index, b.status, b.startPrice, b.startZone, b.endPrice, b.endZone, b.reason, b.roundtrips, b.rtpPnl,
        b.squareoffSide, b.squareoffQty, b.squareoffPrice, b.squareoffPnl, b.carryInSide, b.carryInQty, b.carryInPrice,
        b.trend, b.kind, b.recoveryAction, b.recoverySide, b.recoveryQty, b.recoveryPrice, b.recoveryPnl,
        new Date(b.startedAt), date(b.closedAt)]);
    return { ...b, id: res.insertId };
  }
  async updateBasket(id: number, patch: BasketPatch) {
    const { sets, values } = patchSql(patch, BASKET_COLUMNS);
    if (!sets.length) return;
    await this.pool.execute(`UPDATE baskets SET ${sets.join(", ")} WHERE id = ?`, [...values, id] as never[]);
  }
  async listBaskets(botId: number, limit: number) {
    const [rows] = await this.pool.query<Row[]>(
      "SELECT * FROM baskets WHERE bot_id = ? ORDER BY idx DESC LIMIT ?", [botId, limit]);
    return rows.map(basketFromRow);
  }
  async insertEvent(e: EventRecord) {
    await this.pool.execute("INSERT INTO events (bot_id, level, message, created_at) VALUES (?,?,?,?)",
      [e.botId, e.level, e.message.slice(0, 1000), new Date(e.time)]);
  }
  async createAlert(a: { exchange: AlertRecord["exchange"]; symbol: string; upper: string | null; lower: string | null }) {
    const now = Date.now();
    const [res] = await this.pool.execute<ResultSetHeader>(
      "INSERT INTO price_alerts (exchange, symbol, upper_price, lower_price, status, created_at) VALUES (?,?,?,?,?,?)",
      [a.exchange, a.symbol, a.upper, a.lower, "watching", new Date(now)]);
    return { ...a, id: res.insertId, status: "watching" as const, triggeredAt: null, triggeredPrice: null, createdAt: now };
  }
  async listAlerts(): Promise<AlertRecord[]> {
    const [rows] = await this.pool.query<Row[]>("SELECT * FROM price_alerts WHERE deleted_at IS NULL ORDER BY id DESC");
    return rows.map(r => ({
      id: Number(r.id), exchange: r.exchange as AlertRecord["exchange"], symbol: String(r.symbol),
      upper: decOrNull(r.upper_price), lower: decOrNull(r.lower_price), status: r.status as AlertRecord["status"],
      triggeredAt: msOrNull(r.triggered_at), triggeredPrice: decOrNull(r.triggered_price), createdAt: ms(r.created_at),
    }));
  }
  async updateAlert(id: number, patch: Partial<Pick<AlertRecord, "status" | "triggeredAt" | "triggeredPrice">>) {
    const sets: string[] = [], values: unknown[] = [];
    if (patch.status !== undefined) { sets.push("status = ?"); values.push(patch.status); }
    if (patch.triggeredAt !== undefined) { sets.push("triggered_at = ?"); values.push(date(patch.triggeredAt)); }
    if (patch.triggeredPrice !== undefined) { sets.push("triggered_price = ?"); values.push(patch.triggeredPrice); }
    if (!sets.length) return;
    await this.pool.execute(`UPDATE price_alerts SET ${sets.join(", ")} WHERE id = ?`, [...values, id] as never[]);
  }
  async deleteAlert(id: number) {
    await this.pool.execute("UPDATE price_alerts SET deleted_at = ? WHERE id = ?", [new Date(), id]);
  }
  // ── Invoices ──
  private partyFromRow(r: Row): InvoiceParty {
    return {
      id: Number(r.id), kind: r.kind as InvoicePartyKind, name: String(r.name), address: String(r.address),
      contact: String(r.contact), prefix: r.prefix == null ? "" : String(r.prefix), logo: r.logo === null || r.logo === undefined ? null : String(r.logo),
      layout: isDocLayout(r.layout) ? r.layout : "classic", createdAt: ms(r.created_at),
    };
  }
  async listInvoiceParties(kind: InvoicePartyKind) {
    const [rows] = await this.pool.execute<Row[]>("SELECT * FROM invoice_parties WHERE kind = ? AND deleted_at IS NULL ORDER BY id", [kind]);
    return rows.map(r => this.partyFromRow(r));
  }
  async getInvoiceParty(id: number) {
    const [rows] = await this.pool.execute<Row[]>("SELECT * FROM invoice_parties WHERE id = ? AND deleted_at IS NULL", [id]);
    return rows[0] ? this.partyFromRow(rows[0]) : null;
  }
  async saveInvoiceParty(p: { id?: number; kind: InvoicePartyKind; name: string; address: string; contact: string; logo?: string | null; prefix?: string; layout?: DocLayout }) {
    let id = p.id;
    if (id) {
      if (p.logo === undefined) {
        await this.pool.execute("UPDATE invoice_parties SET name = ?, address = ?, contact = ? WHERE id = ? AND deleted_at IS NULL",
          [p.name, p.address, p.contact, id]);
      } else {
        await this.pool.execute("UPDATE invoice_parties SET name = ?, address = ?, contact = ?, logo = ? WHERE id = ? AND deleted_at IS NULL",
          [p.name, p.address, p.contact, p.logo, id]);
      }
      if (p.prefix !== undefined) await this.pool.execute("UPDATE invoice_parties SET prefix = ? WHERE id = ? AND deleted_at IS NULL", [p.prefix, id]);
      if (p.layout !== undefined) await this.pool.execute("UPDATE invoice_parties SET layout = ? WHERE id = ? AND deleted_at IS NULL", [p.layout, id]);
    } else {
      const [res] = await this.pool.execute<ResultSetHeader>(
        "INSERT INTO invoice_parties (kind, name, address, contact, prefix, logo, layout, created_at) VALUES (?,?,?,?,?,?,?,?)",
        [p.kind, p.name, p.address, p.contact, p.prefix ?? "", p.logo ?? null, p.layout ?? "classic", new Date()]);
      id = res.insertId;
    }
    const saved = await this.getInvoiceParty(id);
    if (!saved) throw new Error("Profile not found");
    return saved;
  }
  async listLetterheads() {
    const [rows] = await this.pool.query<Row[]>("SELECT party_id, file_name FROM invoice_letterheads ORDER BY party_id");
    return rows.map(r => ({ partyId: Number(r.party_id), fileName: String(r.file_name) }));
  }
  async getLetterhead(partyId: number) {
    const [rows] = await this.pool.execute<Row[]>("SELECT file_name, docx FROM invoice_letterheads WHERE party_id = ?", [partyId]);
    return rows[0] ? { fileName: String(rows[0].file_name), docx: rows[0].docx as Buffer } : null;
  }
  async saveLetterhead(partyId: number, file: { fileName: string; docx: Buffer } | null) {
    if (!file) {
      await this.pool.execute("DELETE FROM invoice_letterheads WHERE party_id = ?", [partyId]);
      return;
    }
    await this.pool.execute(
      "INSERT INTO invoice_letterheads (party_id, file_name, docx, updated_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE file_name = VALUES(file_name), docx = VALUES(docx), updated_at = VALUES(updated_at)",
      [partyId, file.fileName, file.docx, new Date()]);
  }
  async deleteInvoiceParty(id: number) {
    await this.pool.execute("UPDATE invoice_parties SET deleted_at = ? WHERE id = ?", [new Date(), id]);
  }
  async listInvoiceWallets() {
    const [rows] = await this.pool.query<Row[]>("SELECT * FROM invoice_wallets WHERE deleted_at IS NULL ORDER BY id");
    return rows.map(r => ({
      id: Number(r.id), label: String(r.label), address: String(r.address), partyId: r.party_id == null ? null : Number(r.party_id), createdAt: ms(r.created_at),
    }));
  }
  async saveInvoiceWallet(w: { id?: number; label: string; address: string; partyId?: number | null }) {
    let id = w.id;
    if (id && w.partyId !== undefined) {
      await this.pool.execute("UPDATE invoice_wallets SET label = ?, address = ?, party_id = ? WHERE id = ? AND deleted_at IS NULL", [w.label, w.address, w.partyId, id]);
    } else if (id) await this.pool.execute("UPDATE invoice_wallets SET label = ?, address = ? WHERE id = ? AND deleted_at IS NULL", [w.label, w.address, id]);
    else {
      const [res] = await this.pool.execute<ResultSetHeader>(
        "INSERT INTO invoice_wallets (label, address, party_id, created_at) VALUES (?,?,?,?)", [w.label, w.address, w.partyId ?? null, new Date()]);
      id = res.insertId;
    }
    const found = (await this.listInvoiceWallets()).find(x => x.id === id);
    if (!found) throw new Error("Wallet not found");
    return found;
  }
  async deleteInvoiceWallet(id: number) {
    await this.pool.execute("UPDATE invoice_wallets SET deleted_at = ? WHERE id = ?", [new Date(), id]);
  }
  private invoiceFromRow(r: Row): InvoiceHistoryRow {
    return {
      id: Number(r.id), mode: r.mode as InvoiceHistoryRow["mode"], batchId: String(r.batch_id), number: String(r.number),
      date: String(r.invoice_date), issuer: String(r.issuer), billTo: String(r.bill_to), description: String(r.description),
      total: dec(r.total), fileName: String(r.file_name), createdAt: ms(r.created_at),
    };
  }
  async insertInvoice(i: Omit<InvoiceHistoryRow, "id" | "createdAt"> & { docx: Buffer }) {
    const now = Date.now();
    const [res] = await this.pool.execute<ResultSetHeader>(
      "INSERT INTO invoices (mode, batch_id, number, invoice_date, issuer, bill_to, description, total, file_name, docx, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      [i.mode, i.batchId, i.number, i.date, i.issuer, i.billTo, i.description, i.total, i.fileName, i.docx, new Date(now)]);
    const { docx: _x, ...row } = i;
    return { ...row, id: res.insertId, createdAt: now };
  }
  async listInvoices(limit: number) {
    const [rows] = await this.pool.query<Row[]>(
      "SELECT id, mode, batch_id, number, invoice_date, issuer, bill_to, description, total, file_name, created_at FROM invoices ORDER BY id DESC LIMIT ?",
      [limit]);
    return rows.map(r => this.invoiceFromRow(r));
  }
  async getInvoiceFile(id: number) {
    const [rows] = await this.pool.execute<Row[]>("SELECT file_name, docx FROM invoices WHERE id = ?", [id]);
    return rows[0] ? { fileName: String(rows[0].file_name), docx: rows[0].docx as Buffer } : null;
  }
  async deleteInvoice(id: number) {
    const [res] = await this.pool.execute<ResultSetHeader>("DELETE FROM invoices WHERE id = ?", [id]);
    return res.affectedRows > 0;
  }
  async deleteAllInvoices() {
    const [res] = await this.pool.execute<ResultSetHeader>("DELETE FROM invoices");
    return res.affectedRows;
  }
  async listInvoiceNumbers(mode: InvoiceMode) {
    const [rows] = await this.pool.execute<Row[]>("SELECT number FROM invoices WHERE mode = ?", [mode]);
    return rows.map(r => String(r.number));
  }
  async listWalletLinks(kind: WalletLink["kind"]) {
    const [rows] = await this.pool.execute<Row[]>("SELECT kind, wallet, party_id, party_name FROM invoice_wallet_links WHERE kind = ?", [kind]);
    return rows.map(r => ({ kind: r.kind as WalletLink["kind"], wallet: String(r.wallet), partyId: Number(r.party_id), partyName: String(r.party_name) }));
  }
  async deleteWalletLinks(kinds: WalletLink["kind"][], partyIds: number[], partyNames: string[]) {
    if (!kinds.length || (!partyIds.length && !partyNames.length)) return 0;
    const where: string[] = [];
    const args: (string | number)[] = [...kinds];
    if (partyIds.length) { where.push(`party_id IN (${partyIds.map(() => "?").join(",")})`); args.push(...partyIds); }
    if (partyNames.length) { where.push(`LOWER(TRIM(party_name)) IN (${partyNames.map(() => "?").join(",")})`); args.push(...partyNames.map(n => n.trim().toLowerCase())); }
    const [res] = await this.pool.execute<ResultSetHeader>(
      `DELETE FROM invoice_wallet_links WHERE kind IN (${kinds.map(() => "?").join(",")}) AND (${where.join(" OR ")})`, args);
    return res.affectedRows;
  }
  async saveWalletLink(l: WalletLink) {
    await this.pool.execute(
      "INSERT INTO invoice_wallet_links (kind, wallet, party_id, party_name, updated_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE party_id = VALUES(party_id), party_name = VALUES(party_name), updated_at = VALUES(updated_at)",
      [l.kind, l.wallet, l.partyId, l.partyName, new Date()]);
  }
  async listWalletDescriptions(kind: WalletDescription["kind"]) {
    const [rows] = await this.pool.execute<Row[]>("SELECT kind, wallet, text FROM invoice_wallet_descriptions WHERE kind = ?", [kind]);
    return rows.map(r => ({ kind: r.kind as WalletDescription["kind"], wallet: String(r.wallet), text: String(r.text) }));
  }
  async saveWalletDescription(d: WalletDescription) {
    await this.pool.execute(
      "INSERT INTO invoice_wallet_descriptions (kind, wallet, text, updated_at) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE text = VALUES(text), updated_at = VALUES(updated_at)",
      [d.kind, d.wallet, d.text, new Date()]);
  }
  async listInvoiceDescriptions() {
    const [rows] = await this.pool.execute<Row[]>("SELECT id, text FROM invoice_descriptions ORDER BY id");
    return rows.map(r => ({ id: Number(r.id), text: String(r.text) }));
  }
  async addInvoiceDescription(text: string) {
    const [res] = await this.pool.execute<ResultSetHeader>("INSERT INTO invoice_descriptions (text, created_at) VALUES (?, ?)", [text, new Date()]);
    return { id: res.insertId, text };
  }
  async deleteInvoiceDescriptions(ids: number[] | null) {
    if (ids && !ids.length) return 0;
    const [res] = ids
      ? await this.pool.query<ResultSetHeader>("DELETE FROM invoice_descriptions WHERE id IN (?)", [ids])
      : await this.pool.execute<ResultSetHeader>("DELETE FROM invoice_descriptions");
    return res.affectedRows;
  }
  async listInvoiceFiles(batchId: string) {
    const [rows] = await this.pool.execute<Row[]>("SELECT file_name, docx FROM invoices WHERE batch_id = ? ORDER BY id", [batchId]);
    return rows.map(r => ({ fileName: String(r.file_name), docx: r.docx as Buffer }));
  }

  private agentiumRow(r: Row): AgentiumInvoice {
    const num = (v: unknown) => (v === null || v === undefined ? null : new Decimal(String(v)).toFixed());
    return {
      id: Number(r.id), company: r.company as AgentiumInvoice["company"], date: r.d ? String(r.d) : null,
      amount: num(r.amount), tokens: num(r.tokens), wallet: r.wallet ? String(r.wallet) : null, sourceFile: r.source_file === null ? null : String(r.source_file),
      fileHash: r.file_hash === null ? null : String(r.file_hash), paid: Number(r.paid) === 1, paidAt: r.paid_at ? ms(r.paid_at) : null,
      createdAt: ms(r.created_at), updatedAt: ms(r.updated_at),
    };
  }
  private static readonly AGENTIUM_COLS = "id, company, DATE_FORMAT(invoice_date, '%Y-%m-%d') AS d, amount, tokens, wallet, source_file, file_hash, paid, paid_at, created_at, updated_at";
  async listAgentiumInvoices() {
    const [rows] = await this.pool.query<Row[]>(`SELECT ${MysqlStore.AGENTIUM_COLS} FROM agentium_invoices ORDER BY company, invoice_date IS NULL, invoice_date, id`);
    return rows.map(r => this.agentiumRow(r));
  }
  private async agentiumById(id: number) {
    const [rows] = await this.pool.execute<Row[]>(`SELECT ${MysqlStore.AGENTIUM_COLS} FROM agentium_invoices WHERE id = ?`, [id]);
    return rows[0] ? this.agentiumRow(rows[0]) : null;
  }
  async addAgentiumInvoice(r: AgentiumInvoiceInput) {
    const now = new Date();
    const [res] = await this.pool.execute<ResultSetHeader>(
      "INSERT INTO agentium_invoices (company, invoice_date, amount, tokens, wallet, source_file, file_hash, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      [r.company, r.date, r.amount, r.tokens, r.wallet, r.sourceFile, r.fileHash, now, now]);
    const row = await this.agentiumById(res.insertId);
    if (!row) throw new Error("Saved invoice not found");
    return row;
  }
  async updateAgentiumInvoice(id: number, patch: Pick<AgentiumInvoice, "date" | "amount" | "tokens" | "wallet">) {
    await this.pool.execute("UPDATE agentium_invoices SET invoice_date = ?, amount = ?, tokens = ?, wallet = ?, updated_at = ? WHERE id = ?",
      [patch.date, patch.amount, patch.tokens, patch.wallet, new Date(), id]);
    return this.agentiumById(id);
  }
  async setAgentiumPaid(id: number, paid: boolean) {
    const now = new Date();
    // paid_at / updated_at only change when the status really changes. MySQL applies SET left to right,
    // so both are compared with the old `paid` before it is overwritten last.
    const flag = paid ? 1 : 0;
    await this.pool.execute("UPDATE agentium_invoices SET paid_at = IF(paid = ?, paid_at, ?), updated_at = IF(paid = ?, updated_at, ?), paid = ? WHERE id = ?",
      [flag, paid ? now : null, flag, now, flag, id]);
    return this.agentiumById(id);
  }
  async deleteAgentiumInvoice(id: number) {
    const [res] = await this.pool.execute<ResultSetHeader>("DELETE FROM agentium_invoices WHERE id = ?", [id]);
    return res.affectedRows > 0;
  }

  async getAgentiumFile(hash: string) {
    const [rows] = await this.pool.execute<Row[]>("SELECT file_name, mime, data, created_at FROM agentium_files WHERE hash = ?", [hash]);
    const r = rows[0];
    return r ? { fileName: String(r.file_name), mime: String(r.mime), data: r.data as Buffer, createdAt: ms(r.created_at) } : null;
  }
  async saveAgentiumFile(hash: string, file: Omit<AgentiumFile, "createdAt">) {
    await this.pool.execute("INSERT IGNORE INTO agentium_files (hash, file_name, mime, data, created_at) VALUES (?,?,?,?,?)",
      [hash, file.fileName, file.mime, file.data, new Date()]);
  }
  async deleteAgentiumFile(hash: string) {
    await this.pool.execute("DELETE FROM agentium_files WHERE hash = ?", [hash]);
  }

  async getBillingFile(name: string) {
    const [rows] = await this.pool.execute<Row[]>("SELECT file_name, mime, data, updated_at FROM billing_files WHERE name = ?", [name]);
    const r = rows[0];
    return r ? { fileName: String(r.file_name), mime: String(r.mime), data: r.data as Buffer, updatedAt: ms(r.updated_at) } : null;
  }
  async saveBillingFile(name: string, file: Omit<BillingFile, "updatedAt"> | null) {
    if (!file) {
      await this.pool.execute("DELETE FROM billing_files WHERE name = ?", [name]);
      return;
    }
    await this.pool.execute(
      "INSERT INTO billing_files (name, file_name, mime, data, updated_at) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE file_name = VALUES(file_name), mime = VALUES(mime), data = VALUES(data), updated_at = VALUES(updated_at)",
      [name, file.fileName, file.mime, file.data, new Date()]);
  }

  async getSetting(name: string) {
    const [rows] = await this.pool.execute<Row[]>("SELECT value FROM app_settings WHERE name = ?", [name]);
    return rows[0] ? String(rows[0].value) : null;
  }
  async setSetting(name: string, value: string | null) {
    if (value === null) await this.pool.execute("DELETE FROM app_settings WHERE name = ?", [name]);
    else await this.pool.execute(
      "INSERT INTO app_settings (name, value, updated_at) VALUES (?,?,?) ON DUPLICATE KEY UPDATE value = VALUES(value), updated_at = VALUES(updated_at)",
      [name, value, new Date()]);
  }
  async recentEvents(botId: number, limit: number) {
    const [rows] = await this.pool.query<Row[]>(
      "SELECT * FROM events WHERE bot_id = ? ORDER BY id DESC LIMIT ?", [botId, limit]);
    return rows.map(r => ({
      botId: Number(r.bot_id), level: r.level as EventRecord["level"], message: String(r.message), time: ms(r.created_at),
    }));
  }
}
