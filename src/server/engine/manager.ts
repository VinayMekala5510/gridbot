import Decimal from "decimal.js";
import { exchangeInfo } from "../../shared/exchanges";
import { STOPPED_STATUSES, basketCount, gridModelOf, hasRecovery, hasSides, sideMaxQty } from "../../shared/types";
import type { AccountView, BasketView, BotConfig, ExchangeId, RoundtripView, Snapshot, TradeView } from "../../shared/types";
import { decryptSecret, encryptSecret, maskKey } from "../crypto";
import { HyperliquidAccount, HyperliquidAdapter, validateAddress, validatePrivateKey, verifyHyperliquidKey } from "../exchanges/hyperliquid";
import { BinanceAccount, BinanceAdapter, validateBinanceKey, verifyBinanceKey } from "../exchanges/binance";
import { DeribitAccount, DeribitAdapter, verifyDeribitKey } from "../exchanges/deribit";
import { PaperAdapter } from "../exchanges/paper";
import { fetchPrice } from "../exchanges/prices";
import type { AccountClient, ExchangeAdapter } from "../exchanges/types";
import type { AccountRecord, BotRecord, Store } from "../store/types";
import { GridBot, MAX_OPEN_PER_SIDE, basketView, message } from "./grid";
import { AlertMonitor } from "../alerts";
import { TelegramNotifier, alertMessage, botStoppedMessage } from "../telegram";
import { InvoiceService } from "../invoices/service";
import { BillingService } from "../billing/service";
import { AgentiumService } from "../agentium/service";

export class UserError extends Error {}

export interface AccountInput {
  name: string;
  exchange: ExchangeId;
  publicKey: string;
  secret: string;
  passphrase?: string;
}

export interface ManagerOptions {
  tickMs?: number;
  /** Override adapter creation (tests). */
  adapterFactory?: (config: BotConfig, account: AccountRecord | null) => ExchangeAdapter;
  /** Override the exchange key check (tests). */
  verifyKey?: (exchange: ExchangeId, address: string, privateKey: string) => Promise<unknown>;
}

/** Owns every bot instance, the saved accounts, and the master kill switch. */
export class BotManager {
  private bots = new Map<number, GridBot>();
  private hlAccounts = new Map<number, HyperliquidAccount>();
  private bnAccounts = new Map<number, BinanceAccount>();
  private dbAccounts = new Map<number, DeribitAccount>();
  private frozen = false;
  /** Price alerts, checked by the server every few seconds. */
  readonly alerts: AlertMonitor;
  /** Telegram notifications for price alerts. */
  readonly telegram: TelegramNotifier;
  /** Invoices page (FROM invoices and TO daily records). */
  readonly invoices: InvoiceService;
  /** BILLING page (printed bills on an uploaded layout). */
  readonly billing: BillingService;
  readonly agentium: AgentiumService;

  constructor(private readonly store: Store, private readonly opts: ManagerOptions = {}) {
    this.invoices = new InvoiceService(store);
    this.billing = new BillingService(store);
    this.agentium = new AgentiumService(store);
    this.alerts = new AlertMonitor(store);
    this.telegram = new TelegramNotifier(store);
    this.alerts.onTrigger = async (a, side, price) => {
      if (!this.telegram.status().configured) return "Telegram not set up";
      await this.telegram.send(alertMessage({
        symbol: a.symbol, exchangeLabel: exchangeInfo(a.exchange).label, side, price, upper: a.upper, lower: a.lower, time: Date.now(),
      }));
      return "Sent to Telegram";
    };
  }

  async init(): Promise<void> {
    await this.store.init();
    await this.telegram.init();
    await this.alerts.init();
    await this.invoices.init();
    const accounts = new Map((await this.store.listAccounts()).map(a => [a.id, a]));
    for (const rec of await this.store.listBots()) {
      try {
        const account = rec.config.accountId ? accounts.get(rec.config.accountId) ?? null : null;
        const bot = this.newBot(rec, account);
        await bot.load();
        this.bots.set(rec.id, bot);
        if (rec.status === "idle" || rec.status === "running") bot.start();
      } catch (err) {
        console.error(`Could not resume bot ${rec.id} (${rec.config.name}): ${message(err)}`);
        const stopped = { status: "error" as const, statusReason: `Could not resume after restart: ${message(err)}`, stoppedAt: Date.now() };
        await this.store.updateBot(rec.id, stopped);
        if (rec.status === "idle" || rec.status === "running") void this.notifyStopped({ ...rec, ...stopped });
      }
    }
    // Stopped bots whose orders were not all confirmed canceled keep retrying in the background.
    this.cleanupTimer = setInterval(() => void this.cleanupLeftovers(), 60_000);
    this.cleanupTimer.unref?.();
    void this.cleanupLeftovers();
  }

  private cleanupTimer: NodeJS.Timeout | null = null;

  private async cleanupLeftovers(): Promise<void> {
    for (const bot of this.bots.values()) {
      if (!bot.hasLeftovers) continue;
      try { await bot.cleanupLeftovers(); } catch (err) { console.error(`Leftover cleanup for bot ${bot.id} failed: ${message(err)}`); }
    }
  }

  /** Graceful process shutdown: loops stop, orders stay, bots resume on next start. */
  shutdown(): void {
    this.alerts.stop();
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
    for (const bot of this.bots.values()) bot.suspend();
  }

  // ── Accounts ─────────────────────────────────────────────────────────

  async createAccount(input: AccountInput): Promise<AccountView> {
    const info = exchangeInfo(input.exchange);
    let publicKey = input.publicKey.trim();
    let secret = input.secret.trim();
    if (!publicKey || !secret) throw new UserError(`${info.keyLabel} and ${info.secretLabel} are required`);
    if (!info.accounts) throw new UserError(`${info.label} accounts are not supported yet`);
    try {
      if (isDeribit(input.exchange)) {
        if (!/^[A-Za-z0-9_-]{4,64}$/u.test(publicKey)) throw new Error("Deribit Client ID looks wrong (letters, digits, - and _ only)");
        if (!/^[A-Za-z0-9_-]{8,128}$/u.test(secret)) throw new Error("Deribit Client secret looks wrong (letters, digits, - and _ only)");
        await (this.opts.verifyKey ?? verifyDeribitKey)(input.exchange, publicKey, secret);
      } else if (input.exchange === "binance") {
        ({ apiKey: publicKey, secret } = validateBinanceKey(publicKey, secret));
        if (this.opts.verifyKey) await this.opts.verifyKey(input.exchange, publicKey, secret);
        else await verifyBinanceKey(publicKey, secret);
      } else {
        publicKey = validateAddress(publicKey);
        secret = validatePrivateKey(secret);
        await (this.opts.verifyKey ?? verifyHyperliquidKey)(input.exchange, publicKey, secret);
      }
    } catch (err) {
      throw new UserError(message(err));
    }
    const existing = await this.store.listAccounts();
    if (existing.some(a => a.exchange === input.exchange && a.publicKey === publicKey)) {
      throw new UserError(`This ${info.keyLabel.toLowerCase()} is already saved for ${info.label}`);
    }
    const name = input.name.trim() || `${info.label} ${publicKey.slice(0, 6)}…${publicKey.slice(-4)}`;
    if (existing.some(a => a.name.toLowerCase() === name.toLowerCase())) {
      throw new UserError("An account with this name already exists");
    }
    const rec = await this.store.createAccount({
      name, exchange: input.exchange, publicKey,
      secretEnc: encryptSecret(secret), passphraseEnc: input.passphrase?.trim() ? encryptSecret(input.passphrase.trim()) : null,
    });
    return accountView(rec);
  }

  async deleteAccount(id: number): Promise<void> {
    const inUse = [...this.bots.values()].find(b => b.rec.config.accountId === id && !b.isStopped);
    if (inUse) throw new UserError(`Stop bot "${inUse.rec.config.name}" before deleting its account`);
    await this.store.deleteAccount(id);
    this.hlAccounts.delete(id);
    this.bnAccounts.delete(id);
    this.dbAccounts.delete(id);
  }

  private hyperliquid(account: AccountRecord): HyperliquidAccount {
    let client = this.hlAccounts.get(account.id);
    if (!client) {
      client = new HyperliquidAccount(account.exchange, account.publicKey, decryptSecret(account.secretEnc));
      this.hlAccounts.set(account.id, client);
    }
    return client;
  }

  private binance(account: AccountRecord): BinanceAccount {
    let client = this.bnAccounts.get(account.id);
    if (!client) {
      client = new BinanceAccount(account.publicKey, decryptSecret(account.secretEnc));
      this.bnAccounts.set(account.id, client);
    }
    return client;
  }

  private deribit(account: AccountRecord): DeribitAccount {
    let client = this.dbAccounts.get(account.id);
    if (!client) {
      client = new DeribitAccount(account.exchange, account.publicKey, decryptSecret(account.secretEnc));
      this.dbAccounts.set(account.id, client);
    }
    return client;
  }

  private accountClient(account: AccountRecord): AccountClient {
    if (account.exchange === "binance") return this.binance(account);
    if (isDeribit(account.exchange)) return this.deribit(account);
    return this.hyperliquid(account);
  }

  // ── Bots ─────────────────────────────────────────────────────────────

  private adapterFor(config: BotConfig, account: AccountRecord | null): ExchangeAdapter {
    if (this.opts.adapterFactory) return this.opts.adapterFactory(config, account);
    if (config.mode === "paper") return new PaperAdapter(symbol => fetchPrice(config.exchange, symbol));
    if (!account) throw new UserError("Live bots need an account");
    if (config.exchange === "hyperliquid" || config.exchange === "hyperliquid-testnet") {
      return new HyperliquidAdapter(this.hyperliquid(account));
    }
    if (config.exchange === "binance") return new BinanceAdapter(this.binance(account));
    if (isDeribit(config.exchange)) return new DeribitAdapter(this.deribit(account));
    throw new UserError(`Live trading is not available for ${exchangeInfo(config.exchange).label} yet — use Paper mode`);
  }

  private newBot(rec: BotRecord, account: AccountRecord | null, adapter?: ExchangeAdapter): GridBot {
    return new GridBot(rec, this.store, adapter ?? this.adapterFor(rec.config, account), {
      tickMs: this.opts.tickMs, accountName: account?.name ?? null, isFrozen: () => this.frozen,
      onStopped: bot => void this.notifyStopped(bot.rec),
    });
  }

  /**
   * Telegram message when a bot stops for any reason, through the bot and chat saved for Price
   * Alerts. Never throws: a failed notification is only logged.
   */
  private async notifyStopped(rec: BotRecord): Promise<void> {
    const c = rec.config;
    try {
      if (!this.telegram.status().configured) return;
      const bot = this.bots.get(rec.id);
      const view = bot?.view();
      const sides = await this.store.fillAggregates(rec.id);
      const qty = (s: "buy" | "sell") => new Decimal(sides.find(a => a.side === s)?.qty ?? 0);
      const isBasket = gridModelOf(c) === "basket-grid";
      await this.telegram.send(botStoppedMessage({
        name: c.name, symbol: c.symbol, exchangeLabel: exchangeInfo(c.exchange).label, mode: c.mode, gridModel: gridModelOf(c),
        status: rec.status, reason: rec.statusReason, rtpPnl: rec.realizedPnl, roundtrips: rec.roundtrips,
        squareoffPnl: isBasket ? rec.squareoffPnl : null, basketsClosed: isBasket ? view?.basket?.closed ?? 0 : null,
        netPosition: qty("buy").minus(qty("sell")).toFixed(),
        recovery: view?.recovery ? { position: view.recovery.position, lots: view.recovery.lots.length, avgPrice: view.recovery.avgPrice,
          rtps: view.recovery.rtps, pnl: view.recovery.pnl } : null,
        ordersStillOpen: view ? view.openEntries.length + view.openTargets.length : 0,
        time: rec.stoppedAt ?? Date.now(),
      }));
      console.log(`Bot ${rec.id} (${c.name}) stopped: Telegram notification sent`);
    } catch (err) {
      console.error(`Bot ${rec.id} (${c.name}) stopped: Telegram notification failed: ${message(err)}`);
    }
  }

  async createBot(input: BotConfig): Promise<number> {
    if (this.frozen) throw new UserError("Master kill switch is in progress");
    const config: BotConfig = { ...input, name: input.name.trim(), symbol: input.symbol.trim().toUpperCase() };
    config.gridModel = gridModelOf(config);
    const SIDE_FIELDS = ["favourSpread", "favourTargetSpread", "favourStepQty",
      "unfavourSpread", "unfavourTargetSpread", "unfavourStepQty"] as const;
    if (config.gridModel === "step-grid") {
      config.totalDistance = null; config.basketDistance = null;
      for (const k of SIDE_FIELDS) config[k] = null;
      config.favourQty = null; config.unfavourQty = null;
      config.recoveryQty = null; config.maxRecoveryLots = null;
    } else if (SIDE_FIELDS.some(k => config[k])) {
      // Favour/Unfavour basket-grid: the single spread/target/qty/step fields are not used; they mirror
      // the Favour settings (and Favour + Unfavour max basket qty) so every stored bot keeps a complete config.
      const labels = { favourSpread: "Favour spread", favourTargetSpread: "Favour target spread", favourStepQty: "Favour Per Step Qty",
        unfavourSpread: "Unfavour spread", unfavourTargetSpread: "Unfavour target spread", unfavourStepQty: "Unfavour Per Step Qty" };
      for (const k of SIDE_FIELDS) if (!config[k]) throw new UserError(`${labels[k]} is required`);
      config.spread = config.favourSpread!;
      config.targetSpread = config.favourTargetSpread!;
      config.stepQty = config.favourStepQty!;
      // Max basket qty per side = Steps × that side's Qty (per step order size); stored for display.
      for (const k of ["favourStepQty", "unfavourStepQty"] as const) {
        if (!(Number(config[k]) > 0)) throw new UserError(`${labels[k]} must be greater than 0`);
      }
      if (Number.isInteger(config.steps) && config.steps > 0) {
        config.favourQty = sideMaxQty(config, "favour");
        config.unfavourQty = sideMaxQty(config, "unfavour");
        config.mmQty = new Decimal(config.favourQty).plus(config.unfavourQty).toFixed();
      }
    }
    // Recovery-grid (basket-grid only): blank or 0 = off.
    if (config.gridModel === "basket-grid") {
      const rq = config.recoveryQty ? new Decimal(config.recoveryQty) : null;
      if (!rq || rq.isZero()) {
        config.recoveryQty = null; config.maxRecoveryLots = null;
      } else {
        config.recoveryQty = rq.toFixed();
        if (config.maxRecoveryLots !== null && config.maxRecoveryLots !== undefined &&
          (!Number.isInteger(config.maxRecoveryLots) || config.maxRecoveryLots < 1)) {
          throw new UserError("Max Recovery Lots must be a whole number of at least 1 (leave it blank for no limit)");
        }
        config.maxRecoveryLots = config.maxRecoveryLots ?? null;
      }
    }
    validateNumbers(config);
    if ([...this.bots.values()].some(b => b.rec.config.name.toLowerCase() === config.name.toLowerCase())) {
      throw new UserError(`A bot named "${config.name}" already exists`);
    }

    let account: AccountRecord | null = null;
    if (config.mode === "live") {
      if (!exchangeInfo(config.exchange).live) {
        throw new UserError(`Live trading is not available for ${exchangeInfo(config.exchange).label} yet — use Paper mode`);
      }
      if (!config.accountId) throw new UserError("Choose an account for live trading");
      account = await this.store.getAccount(config.accountId);
      if (!account) throw new UserError("The selected account no longer exists");
      if (account.exchange !== config.exchange) {
        throw new UserError(`Account "${account.name}" is for ${exchangeInfo(account.exchange).label}, not ${exchangeInfo(config.exchange).label}`);
      }
    } else {
      config.accountId = null;
    }

    const adapter = this.adapterFor(config, account);
    const draft: BotRecord = {
      id: 0, config, status: "idle", statusReason: null, entryFilledQty: "0", roundtrips: 0, realizedPnl: "0",
      squareoffPnl: "0", recoveryRtps: 0, recoveryPnl: "0", recoveryLots: [],
      fees: "0", lastPrice: null, fillCursor: Date.now(), createdAt: Date.now(), stoppedAt: null,
    };
    if (hasRecovery(config) && adapter.preflight) {
      throw new UserError(`Recovery-grid needs a venue that can go short: ${exchangeInfo(config.exchange).label} is a spot market. Leave Recovery Quantity blank`);
    }
    let levels;
    let price: Decimal;
    try {
      levels = await GridBot.computeLevels(draft, adapter);
      price = await adapter.getPrice(config.symbol);
    } catch (err) {
      throw new UserError(message(err));
    }
    if (!levels.length) throw new UserError("No grid level falls inside the upper/lower limits — widen the limits or reduce the spread");
    if (price.gt(config.upperLimit) || price.lt(config.lowerLimit)) {
      throw new UserError(`Current ${config.symbol} price ${price.toFixed()} is outside your limits ${config.lowerLimit}–${config.upperLimit}`);
    }
    const lowest = levels.reduce((min, l) => (l.price.lt(min) ? l.price : min), levels[0].price);
    const lowestTarget = lowest.minus(config.targetSpread);
    try {
      // Every order size the bot will use must be valid on the venue (min size, decimals, min value).
      const sizes = hasSides(config) ? [config.favourStepQty!, config.unfavourStepQty!] : [config.stepQty];
      if (hasRecovery(config)) sizes.push(config.recoveryQty!);
      for (const size of sizes) {
        await adapter.validateOrder(config.symbol, lowestTarget.gt(0) ? Decimal.min(lowest, lowestTarget) : lowest, new Decimal(size));
      }
    } catch (err) {
      throw new UserError(message(err));
    }

    // Spot venues: the account must hold the coins for the first sells and the quote for the first buys.
    if (adapter.preflight) {
      const stepQty = new Decimal(config.stepQty);
      const perSide = { buy: 0, sell: 0 };
      const first = [...levels]
        .sort((a, b) => a.price.minus(price).abs().cmp(b.price.minus(price).abs()))
        .filter(l => (perSide[l.side] < MAX_OPEN_PER_SIDE ? (perSide[l.side]++, true) : false));
      const need = first.reduce((n, l) => (l.side === "sell"
        ? { ...n, base: n.base.plus(stepQty) }
        : { ...n, quote: n.quote.plus(l.price.times(stepQty)) }), { base: new Decimal(0), quote: new Decimal(0) });
      try { await adapter.preflight(config.symbol, need); } catch (err) { throw new UserError(message(err)); }
    }

    const rec = await this.store.createBot(config, "idle");
    const bot = this.newBot(rec, account, adapter);
    await bot.load();
    this.bots.set(rec.id, bot);
    bot.start();
    return rec.id;
  }

  /** Every completed roundtrip of a bot (newest first), straight from storage. */
  /** Exchange-style trade history: every fill of a bot, newest first, with realized PnL on target fills. */
  async trades(id: number, limit = 1000): Promise<TradeView[]> {
    const bot = this.bots.get(id);
    if (!bot) throw new UserError("Bot not found");
    const inverse = bot.isInverse;
    return (await this.store.tradeHistory(id, limit)).map(f => {
      const price = new Decimal(f.price), qty = new Decimal(f.qty);
      let realized: string | null = null;
      if (f.role === "target" && f.refPrice) {
        const ref = new Decimal(f.refPrice);
        const coins = inverse ? qty.div(ref) : qty;
        // target SELL closes a buy entry; target BUY closes a sell entry
        const pnl = f.side === "sell" ? price.minus(ref).times(coins) : ref.minus(price).times(coins);
        realized = pnl.toDecimalPlaces(10).toFixed();
      }
      return {
        id: f.id, time: f.time, side: f.side, role: f.role, level: f.level, price: f.price, qty: f.qty,
        value: (inverse ? qty : qty.times(price)).toDecimalPlaces(8).toFixed(), fee: f.fee, realizedPnl: realized,
        exchangeOrderId: f.exchangeOrderId, tradeId: f.tradeId,
      };
    });
  }

  /** Every basket of a basket-grid bot, newest first (the Basket Route). */
  async baskets(id: number, limit = 2000): Promise<BasketView[]> {
    if (!this.bots.has(id)) throw new UserError("Bot not found");
    return (await this.store.listBaskets(id, limit)).map(basketView);
  }

  async roundtrips(id: number, limit = 2000): Promise<RoundtripView[]> {
    if (!this.bots.has(id)) throw new UserError("Bot not found");
    return (await this.store.recentRoundtrips(id, limit)).map(r => ({
      entryOrderId: r.entryOrderId, targetOrderId: r.targetOrderId, level: r.level, entrySide: r.entrySide,
      entryPrice: r.entryPrice, exitPrice: r.exitPrice, qty: r.qty, pnl: r.pnl, time: r.time,
    }));
  }

  async stopBot(id: number): Promise<void> {
    const bot = this.bots.get(id);
    if (!bot) throw new UserError("Bot not found");
    await bot.kill("Stopped with the instance kill switch");
  }

  async archiveBot(id: number): Promise<void> {
    const bot = this.bots.get(id);
    if (!bot) throw new UserError("Bot not found");
    if (!bot.isStopped) throw new UserError("Stop the bot before removing it");
    await this.store.archiveBot(id);
    this.bots.delete(id);
  }

  /** Master kill switch: freeze every loop, stop every bot, blanket-cancel every live account. */
  async killAll(): Promise<{ bots: number; accountCancels: { account: string; canceled: number; failed: number; error?: string }[] }> {
    this.frozen = true;
    try {
      const active = [...this.bots.values()].filter(b => !STOPPED_STATUSES.includes(b.rec.status));
      await Promise.allSettled(active.map(b => b.kill("Stopped by the MASTER KILL SWITCH")));
      const accountCancels = [];
      for (const account of await this.store.listAccounts()) {
        if (!exchangeInfo(account.exchange).live) continue;
        try {
          const res = await this.accountClient(account).cancelAllOpen();
          accountCancels.push({ account: account.name, ...res });
        } catch (err) {
          accountCancels.push({ account: account.name, canceled: 0, failed: 0, error: message(err) });
        }
      }
      return { bots: active.length, accountCancels };
    } finally {
      this.frozen = false;
    }
  }

  async price(exchange: ExchangeId, symbol: string): Promise<string> {
    try { return (await fetchPrice(exchange, symbol)).toFixed(); } catch (err) { throw new UserError(message(err)); }
  }

  async snapshot(): Promise<Snapshot> {
    const bots = [...this.bots.values()].map(b => b.view()).sort((a, b) => b.id - a.id);
    const accounts = (await this.store.listAccounts()).map(accountView);
    return {
      serverTime: Date.now(), storage: this.store.kind, frozen: this.frozen,
      totals: {
        netPnl: bots.reduce((s, b) => s.plus(b.netPnl), new Decimal(0)).toFixed(),
        rtpPnl: sum(bots.map(b => b.realizedPnl)),
        squareoffPnl: sum(bots.map(b => b.squareoffPnl)),
        recoveryPnl: sum(bots.map(b => b.recovery?.pnl ?? "0")),
        recoveryRtps: bots.reduce((s, b) => s + (b.recovery?.rtps ?? 0), 0),
        realizedPnl: sum(bots.map(b => b.realizedPnl)),
        unrealizedPnl: sum(bots.map(b => b.unrealizedPnl)),
        fees: sum(bots.map(b => b.fees)),
        runningBots: bots.filter(b => b.status === "running" || b.status === "idle").length,
        totalBots: bots.length,
        roundtrips: bots.reduce((s, b) => s + b.roundtrips, 0),
      },
      bots, accounts, alerts: this.alerts.view(),
    };
  }
}

function isDeribit(exchange: ExchangeId): boolean {
  return exchange === "deribit" || exchange === "deribit-testnet";
}

function accountView(a: AccountRecord): AccountView {
  return {
    id: a.id, name: a.name, exchange: a.exchange, publicKeyMasked: maskKey(a.publicKey),
    hasPassphrase: a.passphraseEnc !== null, createdAt: a.createdAt,
  };
}

function validateNumbers(c: BotConfig) {
  const num = (label: string, v: string) => {
    let d: Decimal;
    try { d = new Decimal(v); } catch { throw new UserError(`${label} must be a number`); }
    if (!d.isFinite() || d.lte(0)) throw new UserError(`${label} must be greater than 0`);
    return d;
  };
  if (!c.name) throw new UserError("BotName is required");
  if (!c.symbol) throw new UserError("Coin / asset symbol is required");
  const spread = num("Spread", c.spread);
  const targetSpread = num("Target spread", c.targetSpread);
  const stepQty = num("Per step quantity", c.stepQty);
  const mmQty = num("Market making quantity", c.mmQty);
  const upper = num("Upper limit", c.upperLimit);
  const lower = num("Lower limit", c.lowerLimit);
  const entry = num("Bot entry price", c.entryPrice);
  if (!Number.isInteger(c.steps) || c.steps < 1 || c.steps > 100) throw new UserError("Steps must be a whole number from 1 to 100");
  if (mmQty.lt(stepQty)) throw new UserError("Market making quantity must be at least one per-step quantity");
  if (!lower.lt(entry) || !entry.lt(upper)) throw new UserError("Entry price must be between the lower and upper limits");
  const range = upper.minus(lower);
  if (spread.gte(range)) throw new UserError("Spread is wider than the whole price range");
  if (targetSpread.gte(range)) {
    throw new UserError(`Target spread ${targetSpread.toFixed()} is wider than the whole price range ${lower.toFixed()}–${upper.toFixed()} (${range.toFixed()}). ` +
      `A sell at ${entry.plus(spread).toFixed()} would get its buy target at ${entry.plus(spread).minus(targetSpread).toFixed()}. Check the Target spread field.`);
  }
  if (gridModelOf(c) === "basket-grid") {
    const total = num("Total distance", c.totalDistance ?? "");
    const basket = num("Basket distance", c.basketDistance ?? "");
    if (basket.gt(total)) throw new UserError("Basket distance must not be larger than the total distance");
    if (hasSides(c)) {
      const fs = num("Favour spread", c.favourSpread!), ft = num("Favour target spread", c.favourTargetSpread!);
      const us = num("Unfavour spread", c.unfavourSpread!), ut = num("Unfavour target spread", c.unfavourTargetSpread!);
      if (!fs.lt(basket)) throw new UserError(`Favour spread ${fs.toFixed()} must be smaller than the basket distance ${basket.toFixed()}, or no Favour grid level fits inside a basket`);
      if (!us.lt(basket.times(2))) throw new UserError(`Unfavour spread ${us.toFixed()} must be smaller than 2 × basket distance (${basket.times(2).toFixed()}), or no Unfavour grid level fits inside a basket`);
      for (const [label, t] of [["Favour target spread", ft], ["Unfavour target spread", ut]] as const) {
        if (t.gte(range)) throw new UserError(`${label} ${t.toFixed()} is wider than the whole price range ${lower.toFixed()}–${upper.toFixed()}`);
      }
      num("Favour Per Step Qty", c.favourStepQty || c.stepQty);
      num("Unfavour Per Step Qty", c.unfavourStepQty || c.stepQty);
    } else {
      if (!spread.lt(basket)) throw new UserError(`Basket distance ${basket.toFixed()} must be larger than the spread ${spread.toFixed()}, or no grid level fits inside a basket`);
      const n = basketCount(c);
      const perBasket = mmQty.div(n);
      if (perBasket.lt(stepQty)) {
        throw new UserError(`Each basket gets Market making qty ÷ ${n} baskets = ${perBasket.toSignificantDigits(8).toFixed()}, ` +
          `less than one per-step quantity ${stepQty.toFixed()}. Raise Market making qty or the basket distance`);
      }
    }
  }
}

function sum(values: string[]): string {
  return values.reduce((s, v) => s.plus(v), new Decimal(0)).toFixed();
}
