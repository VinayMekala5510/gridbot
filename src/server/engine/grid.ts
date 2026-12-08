import Decimal from "decimal.js";
import { randomBytes } from "node:crypto";
import { STOPPED_STATUSES, basketCount, gridModelOf, hasRecovery, hasSides, sideMaxQty, sideStepQty } from "../../shared/types";
import type { BasketKind, BasketReason, BasketView, BotStatus, BotView, Direction, EventView, OrderRole, OrderView, Side } from "../../shared/types";
import { SQUAREOFF_SLIPPAGE } from "../exchanges/types";
import type { ExchangeAdapter, ExchangeFill } from "../exchanges/types";
import type { BasketRecord, BotRecord, FillRecord, OrderRecord, RoundtripRecord, Store } from "../store/types";

const D = Decimal.clone({ precision: 40 });
type Dec = Decimal;
const ZERO = new D(0);

/** Entry orders resting at once per side: 3 buys + 3 sells, so at most 6 per bot. */
export const MAX_OPEN_PER_SIDE = 3;

const STOPPED: BotStatus[] = STOPPED_STATUSES;

const REASON_TEXT: Record<BasketReason, string> = {
  distance_up: "basket distance reached ↑",
  distance_down: "basket distance reached ↓",
  qty_full: "qty full",
  total_distance: "total distance reached",
};

const ROLE_TEXT: Record<OrderRole, string> = { entry: "Entry", target: "Target", squareoff: "Square-off", recovery: "Recovery" };

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Longest exchange pause the bot waits out before treating errors as real failures. */
const PAUSE_MAX_MS = 3 * 60_000;

/**
 * Temporary, exchange-wide pauses that end by themselves: Deribit refuses orders and cancels with
 * "settlement_in_progress" for ~30 s during its daily 08:00 UTC settlement.
 */
export function isVenuePause(error: string): boolean {
  return /settlement_in_progress|platform_locked|under maintenance/iu.test(error);
}


export interface GridBotOptions {
  tickMs?: number;
  /** Consecutive order-placement failures before the bot halts with an error. */
  maxPlaceErrors?: number;
  /** How often to retry while the exchange is paused (settlement). Default 5 s. */
  pauseRetryMs?: number;
  /** Entry orders allowed to rest at once on each side (default MAX_OPEN_PER_SIDE). */
  maxOpenPerSide?: number;
  accountName?: string | null;
  /** Returns true while the master kill switch is engaged. */
  isFrozen?: () => boolean;
  /** Called once when the bot stops for good (any reason: limits, distance, error, kill switch). */
  onStopped?: (bot: GridBot) => void;
}

interface Level {
  k: number;
  side: Side;
  price: Dec;
  /** Favour/Unfavour bots: which side's settings this level uses (null otherwise). */
  bucket: BasketKind | null;
  targetSpread: Dec;
  /** Order size at this level (Favour/Unfavour per step qty, or the shared Per step qty). */
  stepQty: Dec;
}

/** A move in `dir` continues `trend` (favour) or reverses it (unfavour). No trend yet → favour. */
export function kindOfDirection(dir: Direction, trend: Direction | null): BasketKind {
  return trend === null || trend === dir ? "favour" : "unfavour";
}

/**
 * One independent grid bot instance.
 *
 * Levels: k = 1..steps sells at entry + k·spread, k = -1..-steps buys at
 * entry − k·spread (only levels strictly inside the lower/upper limits).
 * Each level cycles: resting entry → (fill) → resting target at
 * fill-order price ∓ targetSpread → (fill) → roundtrip, level re-armed.
 *
 * Safety:
 * - Volume cap (steps in use): only filled entries whose target has not filled yet
 *   count; a completed roundtrip frees its step. Orders always refill (3 buy + 3 sell);
 *   once open exposure leaves less than one step of room under Market Making Qty, the
 *   bot halts and cancels all. Simultaneous fills can overshoot by the open entries.
 * - Price limits: market above upper / below lower → halt and cancel all.
 * - Kill switch: halt and cancel all.
 */
export class GridBot {
  rec: BotRecord;
  private orders = new Map<number, OrderRecord>();
  private seenTrades = new Set<string>();
  private recentFills: FillRecord[] = [];
  private recentRoundtrips: RoundtripRecord[] = [];
  /** Entries that just filled and whose target is being placed (counted as open exposure). */
  private awaitingTarget = new Map<number, OrderRecord>();
  /** basket-grid: the basket being traded (its start price is the grid's anchor). */
  private basket: BasketRecord | null = null;
  /** basket-grid: leftover the final square-off could not close (e.g. "long 0.3"). */
  private unclosed = "";
  /** Fees of the Recovery-grid order being executed (kept apart from the grid's fees). */
  private recoveryFee = ZERO;
  /** Set on load when the server stopped in the middle of a Recovery-grid order. */
  private recoveryInterrupted: number | null = null;
  private events: EventView[] = [];
  private summary = { buy: { count: 0, qty: ZERO, notional: ZERO }, sell: { count: 0, qty: ZERO, notional: ZERO } };
  private levels: Level[] = [];
  /** Inverse contracts: quantity is in USD, so PnL uses qty / entry price as the coin amount. */
  private inverse = false;
  private chain: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private stopRequested = false;
  private placeErrors = 0;
  private lastWarn = "";
  private lastPriceAt: number | null = null;
  private lastPersistedPrice = 0;
  private lastReconcile = 0;
  private readonly tickMs: number;
  private readonly maxPlaceErrors: number;
  private readonly pauseRetryMs: number;
  private readonly maxOpenPerSide: number;
  private readonly isFrozen: () => boolean;
  private readonly onStopped: ((bot: GridBot) => void) | null;
  readonly accountName: string | null;

  constructor(rec: BotRecord, private readonly store: Store, private readonly adapter: ExchangeAdapter, opts: GridBotOptions = {}) {
    this.rec = rec;
    this.tickMs = opts.tickMs ?? 2000;
    this.maxPlaceErrors = opts.maxPlaceErrors ?? 5;
    this.pauseRetryMs = opts.pauseRetryMs ?? 5000;
    this.maxOpenPerSide = opts.maxOpenPerSide ?? MAX_OPEN_PER_SIDE;
    this.isFrozen = opts.isFrozen ?? (() => false);
    this.onStopped = opts.onStopped ?? null;
    this.accountName = opts.accountName ?? null;
  }

  get id() { return this.rec.id; }
  get symbol() { return this.rec.config.symbol; }
  get isStopped() { return this.stopRequested || !["idle", "running"].includes(this.rec.status); }
  get isLive() { return this.adapter.live; }
  /** Inverse contract (qty in USD, e.g. Deribit BTC-PERPETUAL). */
  get isInverse() { return this.inverse; }

  /**
   * Computes the grid levels (rounded to the venue's tick rules) inside the limits, around the
   * bot entry price (step-grid) or the current basket's start price (basket-grid).
   */
  static async computeLevels(rec: BotRecord, adapter: ExchangeAdapter, anchor?: Dec, trend: Direction | null = null): Promise<Level[]> {
    const c = rec.config;
    const entry = anchor ?? new D(c.entryPrice);
    const lower = new D(c.lowerLimit), upper = new D(c.upperLimit);
    const levels: Level[] = [];
    for (let i = 1; i <= c.steps; i++) {
      for (const k of [i, -i]) {
        const side: Side = k > 0 ? "sell" : "buy";
        // Favour/Unfavour bots: the side in the previous basket's direction uses the Favour settings.
        const bucket = hasSides(c) ? kindOfDirection(k > 0 ? "up" : "down", trend) : null;
        const spread = new D(bucket === "favour" ? c.favourSpread! : bucket === "unfavour" ? c.unfavourSpread! : c.spread);
        const targetSpread = new D(bucket === "favour" ? c.favourTargetSpread! : bucket === "unfavour" ? c.unfavourTargetSpread! : c.targetSpread);
        const stepQty = await adapter.roundQty(c.symbol, new D(bucket ? sideStepQty(c, bucket) : c.stepQty));
        const raw = entry.plus(spread.times(k));
        if (raw.lte(0)) continue;
        const price = await adapter.roundPrice(c.symbol, raw, side);
        if (price.gt(lower) && price.lt(upper)) levels.push({ k, side, price, bucket, targetSpread, stepQty });
      }
    }
    return levels;
  }

  /** Loads levels and persisted state. Call once before start(). */
  async load(): Promise<void> {
    if (this.isBasket) {
      this.basket = (await this.store.listBaskets(this.id, 1))[0] ?? null;
      const active = !STOPPED.includes(this.rec.status);
      if (this.basket?.recoveryAction === "sending" && active) this.recoveryInterrupted = this.basket.index;
      if (!this.basket && active) this.basket = await this.openBasket(1, new D(this.rec.config.entryPrice));
      else if (this.basket?.status === "closed" && active) {
        // Restarted right after a square-off: the next basket starts where the last one ended.
        const last = this.basket;
        const end = new D(last.endPrice ?? this.rec.config.entryPrice);
        const moved = end.cmp(last.startPrice);
        this.basket = await this.openBasket(last.index + 1, end, null, moved > 0 ? "up" : moved < 0 ? "down" : last.trend);
      }
    }
    this.levels = await GridBot.computeLevels(this.rec, this.adapter, this.basket ? new D(this.basket.startPrice) : undefined, this.basket?.trend ?? null);
    this.inverse = this.adapter.isInverse ? await this.adapter.isInverse(this.symbol) : false;
    const open = await this.store.listOrders(this.id, ["pending", "open"]);
    for (const o of open) this.orders.set(o.id, o);
    for (const t of await this.store.fillTradeIds(this.id, open.map(o => o.id))) this.seenTrades.add(t);
    this.recentFills = await this.store.recentFills(this.id, 50);
    this.recentRoundtrips = await this.store.recentRoundtrips(this.id, 50);
    for (const a of await this.store.fillAggregates(this.id)) {
      this.summary[a.side] = { count: a.count, qty: new D(a.qty), notional: new D(a.notional) };
    }
    this.events = (await this.store.recentEvents(this.id, 30)).map(e => ({ time: e.time, level: e.level, message: e.message }));
  }

  start(): void {
    if (this.isStopped || this.timer) return;
    this.schedule(0);
  }

  /** Stops the loop without touching orders (used for graceful process shutdown). */
  suspend(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stopRequested = true;
  }

  private schedule(delay: number) {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.serial(() => this.tick())
        .catch(err => this.warn(`Tick failed: ${message(err)}`))
        .finally(() => { if (!this.isStopped) this.schedule(this.tickMs); });
    }, delay);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** One full cycle. Exposed for tests. */
  async tick(): Promise<void> {
    if (this.isStopped || this.isFrozen()) return;
    if (this.basket?.status === "closing") {
      await this.halt("error", `The server restarted in the middle of the basket #${this.basket.index} square-off. ` +
        "Check this bot's position on the exchange and close what is left by hand");
      return;
    }
    if (this.recoveryInterrupted !== null) {
      await this.halt("error", `The server restarted in the middle of the Recovery-grid order at the basket #${this.recoveryInterrupted} close. ` +
        "Check the recovery position on the exchange; the bot cannot tell whether that order executed");
      return;
    }
    await this.reconcilePending();

    let price: Dec;
    try {
      price = await this.adapter.getPrice(this.symbol);
    } catch (err) {
      this.warn(`Price unavailable: ${message(err)}`);
      return;
    }
    this.rec.lastPrice = price.toFixed();
    this.lastPriceAt = Date.now();
    if (Date.now() - this.lastPersistedPrice > 10_000) {
      this.lastPersistedPrice = Date.now();
      await this.store.updateBot(this.id, { lastPrice: this.rec.lastPrice });
    }

    const { upperLimit, lowerLimit } = this.rec.config;
    if (price.gt(upperLimit) || price.lt(lowerLimit)) {
      const which = price.gt(upperLimit) ? `rose above the upper limit ${upperLimit}` : `fell below the lower limit ${lowerLimit}`;
      await this.halt("halted_limit_breach", `Market price ${price.toFixed()} ${which}`);
      return;
    }

    await this.syncFills(true);
    if (this.isStopped || this.isFrozen()) return;
    if (this.isBasket) {
      await this.basketRules(price);
      if (this.isStopped || this.isFrozen()) return;
    } else if (this.capReached()) {
      await this.halt("halted_volume_cap", this.capMessage());
      return;
    }

    if (this.rec.status === "idle") {
      this.rec.status = "running";
      await this.store.updateBot(this.id, { status: "running" });
      this.info(`Running. ${this.levels.length} grid levels inside the limits.`);
    }
    await this.reconcileWithExchange();
    if (this.isStopped || this.isFrozen()) return;
    await this.trimEntries(price);
    if (this.isStopped || this.isFrozen()) return;
    await this.placeEntries(price);
  }

  // ── Fills ────────────────────────────────────────────────────────────

  /**
   * Records new fills. With `react`, completed entries get their target and
   * completed targets count a roundtrip; with `react` off (during shutdown)
   * fills are only recorded.
   */
  private async syncFills(react: boolean, include: OrderRecord[] = []): Promise<void> {
    const tracked = [...new Map([...this.orders.values(), ...include].map(o => [o.id, o])).values()]
      .filter(o => o.exchangeOrderId && o.status !== "filled");
    if (!tracked.length) return;
    const byExchangeId = new Map(tracked.map(o => [o.exchangeOrderId!, o]));
    const { fills, cursor } = await this.adapter.fillsFor(this.symbol, tracked.map(o => ({
      exchangeOrderId: o.exchangeOrderId!, side: o.side, price: new D(o.price), qty: new D(o.qty), filledQty: new D(o.filledQty),
    })), this.rec.fillCursor);

    const completed: OrderRecord[] = [];
    for (const fill of [...fills].sort((a, b) => a.time - b.time)) {
      const order = byExchangeId.get(fill.exchangeOrderId);
      if (!order || this.seenTrades.has(fill.tradeId)) continue;
      if (await this.recordFill(order, fill)) completed.push(order);
    }
    if (cursor > this.rec.fillCursor) {
      this.rec.fillCursor = cursor;
      await this.store.updateBot(this.id, { fillCursor: cursor });
    }

    for (const order of completed) {
      if (order.role === "target") await this.completeRoundtrip(order);
      else if (order.role === "entry") this.awaitingTarget.set(order.id, order);
    }
    if (!react) return;
    if (this.capReached()) {
      if (this.isBasket) {
        // basket-grid: a full basket is squared off at once and the next basket starts.
        if (this.rec.lastPrice) await this.squareOff("qty_full", new D(this.rec.lastPrice), new D(this.rec.lastPrice), true);
        return;
      }
      await this.halt("halted_volume_cap", this.capMessage());
      return;
    }
    for (const order of completed) {
      if (this.isStopped || this.isFrozen()) return;
      if (order.role === "entry") await this.placeTarget(order);
    }
  }

  /** Applies one fill. Returns true when the order is now completely filled. */
  private async recordFill(order: OrderRecord, fill: ExchangeFill): Promise<boolean> {
    this.seenTrades.add(fill.tradeId);
    const saved = await this.store.insertFill({
      botId: this.id, orderId: order.id, tradeId: fill.tradeId, level: order.level, role: order.role, side: order.side,
      price: fill.price.toFixed(), qty: fill.qty.toFixed(), fee: fill.fee.toFixed(), time: fill.time,
    });
    if (!saved) return false;

    const prevFilled = new D(order.filledQty);
    const filled = prevFilled.plus(fill.qty);
    const avg = prevFilled.isZero() ? fill.price
      : new D(order.avgFillPrice ?? order.price).times(prevFilled).plus(fill.price.times(fill.qty)).div(filled);
    order.filledQty = filled.toFixed();
    order.avgFillPrice = avg.toDecimalPlaces(18).toFixed();

    this.recentFills = [saved, ...this.recentFills].slice(0, 50);
    const s = this.summary[order.side];
    s.count++; s.qty = s.qty.plus(fill.qty); s.notional = s.notional.plus(fill.qty.times(fill.price));
    if (order.role === "recovery") this.recoveryFee = this.recoveryFee.plus(fill.fee);
    else this.rec.fees = new D(this.rec.fees).plus(fill.fee).toFixed();
    if (order.role === "entry") this.rec.entryFilledQty = new D(this.rec.entryFilledQty).plus(fill.qty).toFixed();

    const done = filled.gte(order.qty);
    if (done) {
      order.status = "filled";
      order.filledAt = fill.time;
      this.orders.delete(order.id);
    }
    await this.store.updateOrder(order.id, {
      filledQty: order.filledQty, avgFillPrice: order.avgFillPrice, status: order.status, filledAt: order.filledAt,
    });
    await this.store.updateBot(this.id, { fees: this.rec.fees, entryFilledQty: this.rec.entryFilledQty });
    this.info(`${ROLE_TEXT[order.role]} ${order.side} L${order.level} filled ${fill.qty.toFixed()} @ ${fill.price.toFixed()}${done ? "" : " (partial)"}`);
    return done;
  }

  private async completeRoundtrip(target: OrderRecord) {
    const entryPrice = new D(target.refPrice ?? target.price);
    const exitPrice = new D(target.avgFillPrice ?? target.price);
    const qty = new D(target.filledQty);
    const entrySide: Side = target.side === "sell" ? "buy" : "sell";
    const coins = this.inverse ? qty.div(entryPrice) : qty;
    const pnl = entrySide === "buy" ? exitPrice.minus(entryPrice).times(coins) : entryPrice.minus(exitPrice).times(coins);
    this.rec.roundtrips++;
    this.rec.realizedPnl = new D(this.rec.realizedPnl).plus(pnl).toFixed();
    const roundtrip: RoundtripRecord = {
      botId: this.id, level: target.level, entryOrderId: target.parentOrderId ?? 0, targetOrderId: target.id, entrySide,
      entryPrice: entryPrice.toFixed(), exitPrice: exitPrice.toFixed(), qty: qty.toFixed(), pnl: pnl.toFixed(), time: Date.now(),
    };
    await this.store.insertRoundtrip(roundtrip);
    this.recentRoundtrips = [roundtrip, ...this.recentRoundtrips].slice(0, 50);
    await this.store.updateBot(this.id, { roundtrips: this.rec.roundtrips, realizedPnl: this.rec.realizedPnl });
    if (this.basket && this.basket.status !== "closed") {
      this.basket.roundtrips++;
      this.basket.rtpPnl = new D(this.basket.rtpPnl).plus(pnl).toDecimalPlaces(18).toFixed();
      await this.store.updateBasket(this.basket.id, { roundtrips: this.basket.roundtrips, rtpPnl: this.basket.rtpPnl });
    }
    this.info(`Roundtrip #${this.rec.roundtrips} on L${target.level}: PnL ${pnl.toSignificantDigits(8).toFixed()}`);
  }

  /**
   * Steps in use: quantity of filled entries whose target has not filled yet. A completed
   * roundtrip frees its step. Counts partly filled entries, waiting targets (remaining
   * qty) and entries that just filled and are about to get their target.
   */
  openExposure(dir?: Direction): Dec {
    // Levels above the anchor (k > 0, sell entries) are the "up" side, below it the "down" side.
    const counts = (level: number) => !dir || (dir === "up" ? level > 0 : level < 0);
    let qty = ZERO;
    for (const o of this.orders.values()) {
      if (!counts(o.level)) continue;
      qty = o.role === "entry" ? qty.plus(o.filledQty) : qty.plus(new D(o.qty).minus(o.filledQty));
    }
    for (const o of this.awaitingTarget.values()) if (counts(o.level)) qty = qty.plus(o.filledQty);
    return qty;
  }

  /** Ceiling on steps in use: Market making qty (step-grid) or one basket's share of it (basket-grid). */
  private capQty(): Dec {
    return this.isBasket ? this.basketQty() : new D(this.rec.config.mmQty);
  }

  /** Favour/Unfavour bots: each side of the grid has its own qty limit. */
  private get sided() { return hasSides(this.rec.config); }

  /** Qty limit of one side: Steps × Favour Per Step Qty in the previous basket's direction, Steps × Unfavour Per Step Qty against it. */
  private sideQty(dir: Direction): Dec {
    const c = this.rec.config;
    return new D(sideMaxQty(c, kindOfDirection(dir, this.basket?.trend ?? null)));
  }

  /** Room left for new filled entries on the side of `level` (whole grid for other bots). */
  private roomFor(level: number): Dec {
    if (!this.sided) return this.capQty().minus(this.openExposure());
    const dir: Direction = level > 0 ? "up" : "down";
    return this.sideQty(dir).minus(this.openExposure(dir));
  }

  /** Grid spread on the side of `level` (Favour or Unfavour spread for Favour/Unfavour bots). */
  private spreadOf(level: number): Dec {
    const c = this.rec.config;
    if (!this.sided) return new D(c.spread);
    return new D(kindOfDirection(level > 0 ? "up" : "down", this.basket?.trend ?? null) === "favour" ? c.favourSpread! : c.unfavourSpread!);
  }

  /** Order size on the side of `level` (Favour or Unfavour per step qty for Favour/Unfavour bots). */
  private stepOf(level: number): Dec {
    const c = this.rec.config;
    if (!this.sided) return new D(c.stepQty);
    return new D(sideStepQty(c, kindOfDirection(level > 0 ? "up" : "down", this.basket?.trend ?? null)));
  }

  /** All steps in use (on either side, for Favour/Unfavour bots): less than one step of room left. */
  private capReached(): boolean {
    if (!this.sided) return this.capQty().minus(this.openExposure()).lt(this.rec.config.stepQty);
    return this.roomFor(1).lt(this.stepOf(1)) || this.roomFor(-1).lt(this.stepOf(-1));
  }

  private capMessage(): string {
    return `All steps in use: open exposure ${this.openExposure().toFixed()} (filled entries whose target has not filled) reached the Market Making Quantity ceiling ${this.rec.config.mmQty}`;
  }

  // ── Orders ───────────────────────────────────────────────────────────

  /**
   * Every 30 s on live venues: orders we think are open but the exchange no longer lists
   * were closed by the exchange (e.g. the rest of a partly filled order was canceled).
   * Fills are recorded first; a partly filled entry gets its target for the filled amount;
   * the level is then free again.
   */
  private async reconcileWithExchange() {
    if (!this.adapter.live || !this.adapter.openOrderIds || Date.now() - this.lastReconcile < 30_000) return;
    this.lastReconcile = Date.now();
    const suspects = () => [...this.orders.values()]
      .filter(o => o.status === "open" && o.exchangeOrderId && Date.now() - o.createdAt > 20_000);
    if (!suspects().length) return;
    let resting: Set<string>;
    try { resting = await this.adapter.openOrderIds(this.symbol); } catch (err) {
      this.warn(`Could not check open orders on the exchange: ${message(err)}`);
      return;
    }
    if (!suspects().some(o => !resting.has(o.exchangeOrderId!))) return;
    await this.syncFills(true); // the order may simply have filled
    if (this.isStopped) return;
    for (const order of suspects()) {
      if (resting.has(order.exchangeOrderId!)) continue;
      const filled = new D(order.filledQty);
      order.status = "canceled";
      order.error = "Closed by the exchange";
      this.orders.delete(order.id);
      await this.store.updateOrder(order.id, { status: "canceled", error: order.error });
      this.event("warn", `${order.role} ${order.side} L${order.level} @ ${order.price} was closed by the exchange` +
        (filled.gt(0) ? ` after filling ${filled.toFixed()} of ${order.qty}` : "") + ".");
      if (order.role === "entry" && filled.gt(0) && !this.isStopped && !this.isFrozen()) {
        await this.placeTarget(order); // target for the part that did fill
      }
    }
  }

  /**
   * Keeps each side's entry window on the levels nearest the market:
   * - cancels entries beyond the per-side limit (e.g. bots started before the 3 + 3 rule);
   * - swaps: when a FREE level (no open entry and no waiting target, i.e. its roundtrip is
   *   complete or it was never used) is closer to the price than the farthest open entry
   *   by at least half a spread, the farthest entry is canceled so the free level can be
   *   placed by placeEntries. A level whose target is still waiting is never re-placed.
   * Partly filled entries are never canceled.
   */
  private async trimEntries(price: Dec) {
    const dist = (p: string | Dec) => new D(p).minus(price).abs();
    const busy = new Set([...this.orders.values()].map(o => o.level));
    const excess: OrderRecord[] = [];
    let swaps = 0;
    for (const side of ["buy", "sell"] as const) {
      const sideLevel = side === "sell" ? 1 : -1;
      const halfSpread = this.spreadOf(sideLevel).div(2);
      const canRefill = this.roomFor(sideLevel).gte(this.stepOf(sideLevel));
      const entries = [...this.orders.values()]
        .filter(o => o.role === "entry" && o.side === side && o.status === "open" && o.exchangeOrderId)
        .sort((a, b) => dist(a.price).cmp(dist(b.price)));
      const pending = [...this.orders.values()].filter(o => o.role === "entry" && o.side === side && o.status === "pending").length;
      const extra = entries.length + pending - this.maxOpenPerSide;
      if (extra > 0) {
        excess.push(...entries.slice(-extra).filter(o => new D(o.filledQty).isZero()));
        continue;
      }
      if (!canRefill || entries.length + pending < this.maxOpenPerSide) continue; // a free slot will be filled anyway
      const free = this.levels.filter(l => l.side === side && !busy.has(l.k)).sort((a, b) => dist(a.price).cmp(dist(b.price)));
      const kept = entries.filter(o => new D(o.filledQty).isZero()); // partly filled entries always stay
      for (const level of free) {
        const farthest = kept[kept.length - 1];
        if (!farthest || !dist(level.price).plus(halfSpread).lt(dist(farthest.price))) break;
        excess.push(farthest);
        kept.pop();
        swaps++;
      }
    }
    if (!excess.length) return;

    let canceled: Set<string>;
    try {
      const res = await this.adapter.cancel(this.symbol, excess.map(o => o.exchangeOrderId!));
      canceled = new Set(res.canceled);
      for (const f of res.failed) {
        if (isVenuePause(f.error)) this.notePause(f.error); // retried on the next tick
        else this.warn(`Could not cancel extra order ${f.exchangeOrderId}: ${f.error}`);
      }
    } catch (err) {
      this.warn(`Could not cancel extra orders: ${message(err)}`);
      return;
    }
    // An order may have filled just before the cancel arrived: record that first.
    if (this.adapter.live) await this.syncFills(true);
    let n = 0;
    for (const order of excess) {
      if (order.status !== "open" || !canceled.has(order.exchangeOrderId!)) continue;
      order.status = "canceled";
      this.orders.delete(order.id);
      await this.store.updateOrder(order.id, { status: "canceled" });
      n++;
    }
    if (n) this.info(swaps
      ? `Moved ${n} entry order(s) closer to the market (free levels nearer the price than the farthest open order)`
      : `Canceled ${n} extra entry order(s) to keep ${this.maxOpenPerSide} buy + ${this.maxOpenPerSide} sell open`);
  }

  private async placeEntries(price: Dec) {
    const busy = new Set([...this.orders.values()].map(o => o.level));
    // Always refill: open orders do not reserve the cap. New entries are placed while
    // filled entry volume still has room for at least one more step; the bot halts
    // once filled volume reaches Market making qty (simultaneous fills may overshoot
    // by up to the open entries).
    // Only a window of levels rests at once: at most MAX_OPEN_PER_SIDE buy entries and as
    // many sell entries. When one fills, the next free level on that side is placed.
    const openPerSide = { buy: 0, sell: 0 };
    for (const o of this.orders.values()) if (o.role === "entry") openPerSide[o.side]++;
    const candidates = this.levels
      .filter(l => !busy.has(l.k))
      .sort((a, b) => a.price.minus(price).abs().cmp(b.price.minus(price).abs()));
    for (const level of candidates) {
      if (this.isStopped || this.isFrozen()) break;
      if (this.roomFor(level.k).lt(level.stepQty)) continue; // that side (or the whole grid) is full
      if (openPerSide[level.side] >= this.maxOpenPerSide) continue;
      const ok = await this.placeOrder({ level: level.k, side: level.side, role: "entry", price: level.price, qty: level.stepQty });
      if (!ok) break;
      openPerSide[level.side]++;
    }
  }

  private async placeTarget(entry: OrderRecord) {
    try { await this.placeTargetInner(entry); } finally { this.awaitingTarget.delete(entry.id); }
  }

  private async placeTargetInner(entry: OrderRecord) {
    const side: Side = entry.side === "buy" ? "sell" : "buy";
    // Favour/Unfavour bots: the target spread of the side this entry's level is on.
    const spread = this.levels.find(l => l.k === entry.level)?.targetSpread ?? new D(this.rec.config.targetSpread);
    const raw = side === "sell" ? new D(entry.price).plus(spread) : new D(entry.price).minus(spread);
    if (raw.lte(0)) {
      await this.halt("error", `Target price for L${entry.level} would be ≤ 0`);
      return;
    }
    const price = await this.adapter.roundPrice(this.symbol, raw, side);
    // Spot venues may take the fee out of the bought coin: close only what was received.
    let qty = new D(entry.filledQty);
    if (this.adapter.netEntryQty && entry.exchangeOrderId) {
      try { qty = await this.adapter.netEntryQty(this.symbol, entry.exchangeOrderId, entry.side, qty); }
      catch (err) { this.warn(`Could not read entry fees, using the full quantity: ${message(err)}`); }
    }
    if (qty.lte(0)) {
      await this.halt("error", `Target quantity for L${entry.level} is zero after fees`);
      return;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (this.isStopped || this.isFrozen()) return;
      const ok = await this.placeOrder({
        level: entry.level, side, role: "target", price, qty,
        parentOrderId: entry.id, refPrice: entry.avgFillPrice ?? entry.price,
      });
      if (ok) return;
      await new Promise(r => setTimeout(r, 1000 * attempt));
    }
    await this.halt("error", `Could not place the target order for L${entry.level} after 3 attempts`);
  }

  private async placeOrder(o: { level: number; side: Side; role: OrderRole; price: Dec; qty: Dec; parentOrderId?: number; refPrice?: string }): Promise<boolean> {
    const clientId = `0x${randomBytes(16).toString("hex")}`;
    const rec = await this.store.createOrder({
      botId: this.id, level: o.level, side: o.side, role: o.role, price: o.price.toFixed(), qty: o.qty.toFixed(),
      filledQty: "0", avgFillPrice: null, status: "pending", exchangeOrderId: null, clientId,
      parentOrderId: o.parentOrderId ?? null, refPrice: o.refPrice ?? null, error: null, createdAt: Date.now(), filledAt: null,
    });
    this.orders.set(rec.id, rec);
    try {
      const { exchangeOrderId } = await this.whilePaused(() =>
        this.adapter.placeLimit({ symbol: this.symbol, side: o.side, price: o.price, qty: o.qty, clientId }));
      rec.status = "open";
      rec.exchangeOrderId = exchangeOrderId;
      await this.store.updateOrder(rec.id, { status: "open", exchangeOrderId });
      this.placeErrors = 0;
      return true;
    } catch (err) {
      this.orders.delete(rec.id);
      rec.status = "rejected";
      rec.error = message(err).slice(0, 500);
      await this.store.updateOrder(rec.id, { status: "rejected", error: rec.error });
      this.event("error", `${o.role} ${o.side} L${o.level} @ ${o.price.toFixed()} rejected: ${rec.error}`);
      if (++this.placeErrors >= this.maxPlaceErrors) {
        await this.halt("error", `${this.placeErrors} order placements failed in a row. Last: ${rec.error}`);
      }
      return false;
    }
  }

  /** Orders saved as "pending" were possibly sent before a crash: find them on the venue by client id. */
  private async reconcilePending() {
    for (const order of [...this.orders.values()].filter(o => o.status === "pending")) {
      let oid: string | null = null;
      try { oid = await this.adapter.lookupByClientId(this.symbol, order.clientId); } catch (err) {
        this.warn(`Could not look up pending order ${order.id}: ${message(err)}`);
        continue;
      }
      if (oid) {
        order.status = "open"; order.exchangeOrderId = oid;
        await this.store.updateOrder(order.id, { status: "open", exchangeOrderId: oid });
        this.info(`Recovered order ${order.id} from the exchange after restart`);
      } else {
        this.orders.delete(order.id);
        order.status = "rejected";
        await this.store.updateOrder(order.id, { status: "rejected", error: "Not found on exchange after restart" });
      }
    }
  }

  // ── Stopping ─────────────────────────────────────────────────────────

  /** Instance kill switch. */
  kill(reason = "Stopped manually"): Promise<void> {
    this.stopRequested = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return this.serial(() => this.finish("killed", reason));
  }

  private async halt(status: BotStatus, reason: string) {
    this.stopRequested = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.finish(status, reason);
  }

  /** Cancels every open order, records last-moment fills and sets the final status. */
  private async finish(status: BotStatus, reason: string) {
    if (STOPPED.includes(this.rec.status)) return;
    const stillOpen = await this.cancelOrders([...this.orders.values()]);
    this.awaitingTarget.clear();
    const note = stillOpen.size ? ` WARNING: ${stillOpen.size} order(s) could not be canceled — check the exchange.` : "";
    this.rec.status = status;
    this.rec.statusReason = `${reason}.${note}`.replace(/\.\./gu, ".");
    this.rec.stoppedAt = Date.now();
    await this.store.updateBot(this.id, {
      status, statusReason: this.rec.statusReason, stoppedAt: this.rec.stoppedAt, lastPrice: this.rec.lastPrice,
    });
    this.event(stillOpen.size || status === "error" ? "error" : "warn", this.rec.statusReason);
    try { this.onStopped?.(this); } catch (err) { this.warn(`Stop notification failed: ${message(err)}`); }
  }

  /**
   * Cancels the given orders (3 tries), records fills that landed before the cancel took effect
   * and marks the rest canceled. Returns the exchange ids that could not be canceled.
   */
  private async cancelOrders(open: OrderRecord[]): Promise<Set<string>> {
    const live = open.filter(o => o.exchangeOrderId);
    let failed: { exchangeOrderId: string; error: string }[] = [];
    let ids = live.map(o => o.exchangeOrderId!);
    const pauseEnds = Date.now() + PAUSE_MAX_MS;
    for (let attempt = 1; attempt <= 3 && ids.length; attempt++) {
      try {
        const res = await this.adapter.cancel(this.symbol, ids);
        failed = res.failed;
      } catch (err) {
        failed = ids.map(id => ({ exchangeOrderId: id, error: message(err) }));
      }
      ids = failed.map(f => f.exchangeOrderId);
      // Exchange paused (e.g. Deribit's daily settlement): wait it out without using up a try.
      if (ids.length && failed.every(f => isVenuePause(f.error)) && Date.now() < pauseEnds) {
        this.notePause(failed[0].error);
        await sleep(this.pauseRetryMs);
        attempt--;
        continue;
      }
      if (ids.length) await sleep(500 * attempt);
    }
    for (const f of failed) this.event("error", `Cancel failed for exchange order ${f.exchangeOrderId}: ${f.error}. Retrying in the background.`);
    // Live venues: fills that landed before the cancel took effect still count.
    // (Paper cancels are instant, so there is nothing to catch up on.)
    if (this.adapter.live) {
      try { await this.syncFills(false, live); } catch (err) { this.warn(`Final fill check failed: ${message(err)}`); }
    }
    const stillOpen = new Set(ids);
    for (const order of open) {
      if (order.status === "filled" || (order.exchangeOrderId && stillOpen.has(order.exchangeOrderId))) continue;
      order.status = "canceled";
      this.orders.delete(order.id);
      await this.store.updateOrder(order.id, { status: "canceled" });
    }
    return stillOpen;
  }

  // ── Exchange pauses (e.g. Deribit's daily 08:00 UTC settlement) ──────

  /**
   * Runs an exchange request; while the exchange reports a short pause (settlement), waits and
   * retries instead of failing, for up to PAUSE_MAX_MS. Such errors never count toward the
   * "5 failed placements in a row" stop.
   */
  private async whilePaused<T>(fn: () => Promise<T>): Promise<T> {
    const ends = Date.now() + PAUSE_MAX_MS;
    for (;;) {
      try { return await fn(); } catch (err) {
        if (!isVenuePause(message(err)) || Date.now() >= ends || this.isFrozen()) throw err;
        this.notePause(message(err));
        await sleep(this.pauseRetryMs);
      }
    }
  }

  private lastPauseNote = 0;
  private notePause(error: string) {
    if (Date.now() - this.lastPauseNote < PAUSE_MAX_MS) return; // one note per pause
    this.lastPauseNote = Date.now();
    this.event("warn", `Exchange is paused (${error.replace(/^Deribit: /u, "")}): waiting for it to finish, then continuing`);
  }

  // ── Baskets (basket-grid) ────────────────────────────────────────────

  get isBasket() { return gridModelOf(this.rec.config) === "basket-grid"; }

  /** Quantity each basket may hold: Market making qty / number of baskets. */
  basketQty(): Dec {
    return new D(this.rec.config.mmQty).div(basketCount(this.rec.config));
  }

  /**
   * Route label of a price, in steps of the basket distance from the bot entry price:
   * Start at the entry price, UB1 up to one basket distance above it, UB2 the next, …;
   * LB1, LB2, … below it.
   */
  zoneOf(price: Dec): string {
    const diff = price.minus(this.rec.config.entryPrice);
    if (diff.isZero()) return "Start";
    const n = diff.abs().div(this.rec.config.basketDistance ?? 1).ceil().toNumber();
    return `${diff.gt(0) ? "UB" : "LB"}${n}`;
  }

  private openBasket(index: number, start: Dec, carry: { side: Side; qty: Dec; price: Dec } | null = null,
    trend: Direction | null = null): Promise<BasketRecord> {
    return this.store.createBasket({
      botId: this.id, index, status: "open", startPrice: start.toFixed(), startZone: this.zoneOf(start),
      endPrice: null, endZone: null, reason: null, roundtrips: 0, rtpPnl: "0",
      squareoffSide: null, squareoffQty: "0", squareoffPrice: null, squareoffPnl: "0",
      carryInSide: carry?.side ?? null, carryInQty: carry?.qty.toFixed() ?? "0", carryInPrice: carry?.price.toFixed() ?? null,
      trend: this.sided ? trend : null, kind: null,
      recoveryAction: null, recoverySide: null, recoveryQty: "0", recoveryPrice: null, recoveryPnl: null,
      startedAt: Date.now(), closedAt: null,
    });
  }

  /** Favour/Unfavour bots: how far the price must move in `dir` to close the current basket (1× or 2×). */
  private closeDistance(dir: Direction): Dec {
    const d = new D(this.rec.config.basketDistance ?? Infinity);
    return kindOfDirection(dir, this.basket?.trend ?? null) === "favour" ? d : d.times(2);
  }

  /**
   * Checked every tick after fills are recorded:
   * 1. price reached the total distance from the entry price → square off and stop the bot;
   * 2. price moved the basket distance from the basket's start → square off, next basket starts
   *    one basket distance further (several if the price jumped);
   * 3. the basket's quantity is full (all its steps in use) → square off, next basket starts at the price.
   */
  private async basketRules(price: Dec) {
    const c = this.rec.config, b = this.basket;
    if (!b || b.status !== "open") return;
    const fromEntry = price.minus(c.entryPrice).abs();
    if (fromEntry.gte(c.totalDistance ?? Infinity)) {
      if (await this.squareOff("total_distance", price, price, false)) {
        await this.halt("halted_total_distance",
          `Total distance reached: price ${price.toFixed()} is ${fromEntry.toFixed()} from the entry price ${c.entryPrice} ` +
          `(total distance ${c.totalDistance}). Basket #${b.index} was squared off` +
          (this.unclosed ? `, except a leftover ${this.unclosed} that is still open on the exchange — close it there` : ""));
      }
      return;
    }
    const d = new D(c.basketDistance ?? Infinity);
    const move = price.minus(b.startPrice);
    if (this.sided) {
      // Favour/Unfavour: continuing the previous basket's direction closes after 1× basket distance,
      // reversing it after 2×. If the price jumped further, the extra counts in further 1× steps.
      const dir: Direction = move.gt(0) ? "up" : "down";
      const dist = this.closeDistance(dir);
      if (!move.isZero() && move.abs().gte(dist)) {
        const extra = move.abs().minus(dist).div(d).floor();
        const end = new D(b.startPrice).plus(dist.plus(d.times(extra)).times(move.s));
        await this.squareOff(dir === "up" ? "distance_up" : "distance_down", price, end, true);
        return;
      }
    } else if (move.abs().gte(d)) {
      const end = new D(b.startPrice).plus(d.times(move.abs().div(d).floor()).times(move.s));
      await this.squareOff(move.gt(0) ? "distance_up" : "distance_down", price, end, true);
      return;
    }
    if (this.capReached()) await this.squareOff("qty_full", price, price, true);
  }

  /**
   * Closes the current basket: cancels all its orders, closes its net position with a market
   * order, books the square-off PnL, then (when `openNext`) starts the next basket at `end`
   * with a fresh, empty position. Returns false when the bot had to stop instead.
   */
  private async squareOff(reason: BasketReason, price: Dec, end: Dec, openNext: boolean): Promise<boolean> {
    const b = this.basket;
    if (!b || b.status !== "open") return false;
    b.status = "closing";
    await this.store.updateBasket(b.id, { status: "closing" });

    // 1. Cancel every order of this basket; fills that landed first still count.
    await this.reconcilePending();
    const open = [...this.orders.values()];
    const stillOpen = await this.cancelOrders(open);
    if (stillOpen.size) {
      await this.halt("error", `Basket #${b.index} square-off stopped: ${stillOpen.size} order(s) could not be canceled. Check the position on the exchange`);
      return false;
    }

    // 2. What the basket still holds: filled entries whose target has not (fully) filled.
    const lots: { side: Side; qty: Dec; price: Dec }[] = [];
    for (const o of open) {
      if (o.status === "filled") continue;
      if (o.role === "entry" && new D(o.filledQty).gt(0)) {
        lots.push({ side: o.side, qty: new D(o.filledQty), price: new D(o.avgFillPrice ?? o.price) });
      } else if (o.role === "target") {
        const left = new D(o.qty).minus(o.filledQty);
        if (left.gt(0)) lots.push({ side: o.side === "sell" ? "buy" : "sell", qty: left, price: new D(o.refPrice ?? o.price) });
      }
    }
    for (const e of this.awaitingTarget.values()) lots.push({ side: e.side, qty: new D(e.filledQty), price: new D(e.avgFillPrice ?? e.price) });
    this.awaitingTarget.clear();
    // A small leftover carried in from the previous basket is closed together with this one.
    if (b.carryInSide && new D(b.carryInQty).gt(0)) {
      lots.push({ side: b.carryInSide, qty: new D(b.carryInQty), price: new D(b.carryInPrice ?? price) });
    }
    const net = lots.reduce((s, l) => (l.side === "buy" ? s.plus(l.qty) : s.minus(l.qty)), ZERO);

    // 3. Close the net position at market (up to 3 tries for any part that did not execute).
    const side: Side = net.gt(0) ? "sell" : "buy";
    const target = net.abs();
    let filled = ZERO, notional = ZERO;
    // A new order is sent only after the previous one is confirmed finished on the exchange.
    for (let attempt = 1; attempt <= 3; attempt++) {
      const qty = await this.adapter.roundQty(this.symbol, target.minus(filled)); // below the venue's minimum → 0
      if (qty.lte(0)) break;
      // The slippage cap is tight (0.2%): each retry is priced from the latest market price.
      let ref = price;
      if (attempt > 1) { try { ref = await this.adapter.getPrice(this.symbol); } catch { /* keep the last price */ } }
      const order = await this.marketOrder(side, qty, ref);
      if (order === "stuck") {
        await this.halt("error", `Basket #${b.index} square-off stopped: the market order is still open on the exchange and could not be canceled. ` +
          "Check the order and the position on the exchange");
        return false;
      }
      if (order) {
        filled = filled.plus(order.filledQty);
        notional = notional.plus(new D(order.filledQty).times(order.avgFillPrice ?? price));
      }
      if (filled.lt(target) && attempt < 3) await sleep(1000 * attempt);
    }
    // Whatever is left (IOC partial fills within the 0.2% cap, venue minimum size) is carried into
    // the next basket and closed with it — up to one basket's qty. More than that stops the bot.
    const leftover = target.minus(filled);
    // Direction this basket closed in, and (Favour/Unfavour bots) whether that continued the trend.
    const moved = end.cmp(b.startPrice);
    const dir: Direction | null = reason === "distance_up" ? "up" : reason === "distance_down" ? "down"
      : moved > 0 ? "up" : moved < 0 ? "down" : b.trend;
    const kind: BasketKind | null = this.sided ? (dir ? kindOfDirection(dir, b.trend) : "favour") : null;
    const c = this.rec.config;
    const carryMax = kind ? new D(sideMaxQty(c, kind)) : this.basketQty();
    if (leftover.gt(carryMax)) {
      await this.halt("error", `Basket #${b.index} square-off incomplete: ${side.toUpperCase()} ${leftover.toFixed()} could not be executed ` +
        `within the ${SQUAREOFF_SLIPPAGE * 100}% price cap, more than one basket's qty (${carryMax.toSignificantDigits(12).toFixed()}) to carry forward. Close it on the exchange`);
      return false;
    }
    const closePrice = filled.gt(0) ? notional.div(filled) : price;

    // 4. Square-off PnL: every open lot valued at the close price (same formula as roundtrips).
    //    A carried leftover is valued again from this close price in the next basket, so its
    //    PnL is never counted twice.
    let pnl = ZERO;
    for (const l of lots) {
      const coins = this.inverse ? l.qty.div(l.price) : l.qty;
      pnl = pnl.plus(l.side === "buy" ? closePrice.minus(l.price).times(coins) : l.price.minus(closePrice).times(coins));
    }
    const patch = {
      status: "closed" as const, endPrice: end.toFixed(), endZone: this.zoneOf(end), reason,
      squareoffSide: filled.gt(0) ? side : null, squareoffQty: filled.toFixed(),
      squareoffPrice: filled.gt(0) ? closePrice.toDecimalPlaces(12).toFixed() : null,
      squareoffPnl: pnl.toDecimalPlaces(18).toFixed(), closedAt: Date.now(), kind,
    };
    Object.assign(b, patch);
    await this.store.updateBasket(b.id, patch);
    this.rec.squareoffPnl = new D(this.rec.squareoffPnl).plus(pnl).toDecimalPlaces(18).toFixed();
    await this.store.updateBot(this.id, { squareoffPnl: this.rec.squareoffPnl });
    this.info(`Basket #${b.index} ${b.startZone} → ${patch.endZone}${kind ? ` [${kind === "favour" ? "Favour" : "Unfavour 2×"}]` : ""} closed (${REASON_TEXT[reason]}): ` +
      (filled.gt(0) ? `square-off ${side.toUpperCase()} ${filled.toFixed()} @ ${closePrice.toSignificantDigits(10).toFixed()}` : "position was already 0") +
      `, square-off PnL ${pnl.toSignificantDigits(8).toFixed()}, RTP PnL ${new D(b.rtpPnl).toSignificantDigits(8).toFixed()} (${b.roundtrips} roundtrips)`);
    this.placeErrors = 0;

    // 5. Recovery-grid: one lot against the move (or close the last lot on a reversal). Never on the
    //    final Total Distance stop.
    if (openNext && dir && hasRecovery(c) && !(await this.recoveryTrade(b, dir, price))) return false;

    const carry = leftover.gt(0) ? { side: (net.gt(0) ? "buy" : "sell") as Side, qty: leftover, price: closePrice } : null;
    const held = carry ? `${carry.side === "buy" ? "long" : "short"} ${carry.qty.toFixed()}` : "";
    if (openNext) {
      this.basket = await this.openBasket(b.index + 1, end, carry, dir);
      this.levels = await GridBot.computeLevels(this.rec, this.adapter, end, this.basket.trend);
      this.info(`Basket #${this.basket.index} started at ${end.toFixed()} (${this.basket.startZone}) with ` +
        (carry ? `a small leftover ${held} carried forward from basket #${b.index}` : "position 0") + ` and ${this.levels.length} grid levels`);
    } else if (carry) {
      this.unclosed = held;
      this.event("warn", `A leftover ${held} could not be closed within the price cap and stays open on the exchange (no next basket to carry it into)`);
    }
    return true;
  }

  /**
   * Sends one market order and returns only once the exchange confirms it is finished (filled,
   * or canceled with nothing left to fill). Its filled quantity comes from the exchange's own
   * order record, because the trade feed can arrive minutes late.
   * Returns null when the order was never placed, "stuck" when it is still open and cannot be canceled.
   */
  private async marketOrder(side: Side, qty: Dec, price: Dec, role: "squareoff" | "recovery" = "squareoff"): Promise<OrderRecord | null | "stuck"> {
    const label = ROLE_TEXT[role];
    const clientId = `0x${randomBytes(16).toString("hex")}`;
    const rec = await this.store.createOrder({
      botId: this.id, level: 0, side, role, price: price.toFixed(), qty: qty.toFixed(),
      filledQty: "0", avgFillPrice: null, status: "pending", exchangeOrderId: null, clientId,
      parentOrderId: null, refPrice: null, error: null, createdAt: Date.now(), filledAt: null,
    });
    try {
      const { exchangeOrderId } = await this.whilePaused(() =>
        this.adapter.placeMarket({ symbol: this.symbol, side, qty, clientId, refPrice: price }));
      rec.exchangeOrderId = exchangeOrderId;
    } catch (err) {
      // The request may have reached the exchange even though the reply failed: look for it.
      let found: string | null = null;
      try { found = await this.adapter.lookupByClientId(this.symbol, clientId); } catch { /* treat as not placed only if not found */ }
      if (!found) {
        rec.status = "rejected";
        rec.error = message(err).slice(0, 500);
        await this.store.updateOrder(rec.id, { status: "rejected", error: rec.error });
        this.event("error", `${label} ${side} ${qty.toFixed()} at market rejected: ${rec.error}`);
        return null;
      }
      rec.exchangeOrderId = found;
    }
    rec.status = "open";
    await this.store.updateOrder(rec.id, { status: "open", exchangeOrderId: rec.exchangeOrderId });

    const id = rec.exchangeOrderId!;
    const done = () => (rec.status as OrderRecord["status"]) === "filled";
    const sync = async () => {
      try { await this.syncFills(false, [rec]); } catch (err) { this.warn(`${label} fill check failed: ${message(err)}`); }
    };
    const state = async () => {
      try { return await this.adapter.orderState(this.symbol, id); } catch (err) {
        this.warn(`Could not read ${label.toLowerCase()} order ${id}: ${message(err)}`);
        return null;
      }
    };

    // 1. Wait (up to ~15 s on live venues) until the exchange says the order is finished.
    let st = null as Awaited<ReturnType<typeof state>>;
    for (let i = 0; i < 15; i++) {
      if (i > 0 || this.adapter.live) await sleep(this.adapter.live ? 1000 : 0);
      await sync();
      st = await state();
      if (st && !st.open) break;
    }
    // 2. Still open (e.g. the venue left part of it resting): cancel it and confirm.
    if (!st || st.open) {
      try { await this.adapter.cancel(this.symbol, [id]); } catch (err) { this.warn(`${label} cancel failed: ${message(err)}`); }
      for (let i = 0; i < 5; i++) {
        st = await state();
        if (st && !st.open) break;
        await sleep(1000);
      }
      if (!st || st.open) {
        rec.error = "Still open on the exchange; cancel not confirmed";
        await this.store.updateOrder(rec.id, { error: rec.error });
        return "stuck";
      }
    }
    // 3. Book what the exchange says filled. Fills the trade feed has not shown yet are
    //    recorded from the order record (price = its average fill price).
    await sync();
    const missing = st.filledQty.minus(rec.filledQty);
    if (missing.gt(0)) {
      const recorded = new D(rec.filledQty).times(rec.avgFillPrice ?? 0);
      const avg = st.avgPrice ?? price;
      const missingPrice = new D(rec.filledQty).isZero() || !st.avgPrice ? avg : avg.times(st.filledQty).minus(recorded).div(missing);
      await this.recordFill(rec, { exchangeOrderId: id, tradeId: `${id}:order-state`, price: missingPrice, qty: missing, fee: ZERO, time: Date.now() });
    }
    if (!done()) {
      rec.status = "canceled";
      rec.error = `Executed ${rec.filledQty} of ${rec.qty}`;
      await this.store.updateOrder(rec.id, { status: "canceled", error: rec.error });
    }
    return rec;
  }

  // ── Recovery-grid (basket-grid) ──────────────────────────────────────

  /**
   * Recovery-grid trade at a basket close, one Recovery Quantity lot at a time:
   * - the basket closed against the open recovery position (a down close while short, an up close
   *   while long): buy/sell back the most recent lot → one Recovery RTP;
   * - otherwise: open a new lot against the move (sell on an up close, buy on a down close),
   *   unless Max Recovery Lots are already open.
   * Market order with the same 0.2% IOC cap as square-offs; whatever does not execute is skipped.
   * The recovery position is never closed by the bot itself. Returns false when the bot had to stop.
   */
  private async recoveryTrade(b: BasketRecord, dir: Direction, price: Dec): Promise<boolean> {
    const c = this.rec.config;
    const lots = this.rec.recoveryLots;
    const last = lots.at(-1) ?? null;
    const side: Side = dir === "up" ? "sell" : "buy";
    const closing = !!last && last.side !== side;
    let qty: Dec;
    if (closing) {
      qty = new D(last!.qty);
    } else {
      if (c.maxRecoveryLots && lots.length >= c.maxRecoveryLots) {
        this.info(`Recovery-grid: ${lots.length} lot${lots.length === 1 ? "" : "s"} open = Max Recovery Lots (${c.maxRecoveryLots}), no new lot at basket #${b.index}`);
        return true;
      }
      qty = await this.adapter.roundQty(this.symbol, new D(c.recoveryQty!));
      if (qty.lte(0)) {
        this.event("warn", `Recovery-grid: Recovery Quantity ${c.recoveryQty} is below the venue's minimum size, no lot opened`);
        return true;
      }
    }

    b.recoveryAction = "sending";
    await this.store.updateBasket(b.id, { recoveryAction: "sending" });
    let ref = price;
    try { ref = await this.adapter.getPrice(this.symbol); } catch { /* keep the close price */ }
    this.recoveryFee = ZERO;
    const order = await this.marketOrder(side, qty, ref, "recovery");
    if (order === "stuck") {
      await this.store.updateBasket(b.id, { recoveryAction: null });
      await this.halt("error", `Recovery-grid ${side.toUpperCase()} ${qty.toFixed()} at the basket #${b.index} close is still open on the exchange and could not be canceled. ` +
        "Check the order and the recovery position on the exchange");
      return false;
    }
    const filled = order ? new D(order.filledQty) : ZERO;
    const fee = this.recoveryFee;
    this.recoveryFee = ZERO;
    if (filled.isZero()) {
      b.recoveryAction = null;
      await this.store.updateBasket(b.id, { recoveryAction: null });
      this.event("warn", `Recovery-grid ${side.toUpperCase()} ${qty.toFixed()} at the basket #${b.index} close did not execute ` +
        `within the ${SQUAREOFF_SLIPPAGE * 100}% price cap — skipped${closing ? "; the lot stays open and is closed at the next reversal" : ""}`);
      return true;
    }
    const fillPrice = new D(order!.avgFillPrice ?? ref);
    const partial = filled.lt(qty) ? ` (only ${filled.toFixed()} of ${qty.toFixed()} executed within the price cap)` : "";
    let pnl: Dec | null = null;
    if (closing) {
      const lot = last!;
      const lotQty = new D(lot.qty), lotPrice = new D(lot.price);
      const share = D.min(filled.div(lotQty), 1);
      const coins = this.inverse ? filled.div(lotPrice) : filled;
      const gross = lot.side === "buy" ? fillPrice.minus(lotPrice).times(coins) : lotPrice.minus(fillPrice).times(coins);
      const openFee = new D(lot.fee).times(share);
      pnl = gross.minus(openFee).minus(fee).toDecimalPlaces(18);
      if (filled.gte(lotQty)) lots.pop();
      else { lot.qty = lotQty.minus(filled).toFixed(); lot.fee = new D(lot.fee).minus(openFee).toFixed(); }
      this.rec.recoveryRtps++;
      this.rec.recoveryPnl = new D(this.rec.recoveryPnl).plus(pnl).toDecimalPlaces(18).toFixed();
      this.info(`Recovery RTP #${this.rec.recoveryRtps}: ${side.toUpperCase()} ${filled.toFixed()} @ ${fillPrice.toSignificantDigits(10).toFixed()} ` +
        `closes the ${lot.side === "buy" ? "long" : "short"} lot from basket #${lot.basket} @ ${lot.price}, PnL ${pnl.toSignificantDigits(8).toFixed()}${partial}. ` +
        `Recovery position: ${this.recoveryPositionText()}`);
    } else {
      lots.push({ side, qty: filled.toFixed(), price: fillPrice.toDecimalPlaces(12).toFixed(), fee: fee.toFixed(), basket: b.index, time: Date.now() });
      this.info(`Recovery-grid: ${side.toUpperCase()} ${filled.toFixed()} @ ${fillPrice.toSignificantDigits(10).toFixed()} opens ` +
        `${side === "buy" ? "long" : "short"} lot #${lots.length} at the basket #${b.index} close${partial}. Recovery position: ${this.recoveryPositionText()}`);
    }
    const patch = {
      recoveryAction: (closing ? "close" : "open") as "open" | "close", recoverySide: side, recoveryQty: filled.toFixed(),
      recoveryPrice: fillPrice.toDecimalPlaces(12).toFixed(), recoveryPnl: pnl ? pnl.toFixed() : null,
    };
    Object.assign(b, patch);
    await this.store.updateBasket(b.id, patch);
    await this.store.updateBot(this.id, { recoveryLots: lots, recoveryRtps: this.rec.recoveryRtps, recoveryPnl: this.rec.recoveryPnl });
    return true;
  }

  /** Open recovery position: long (positive) or short (negative) qty and its average price. */
  private recoveryPosition(): { qty: Dec; avg: Dec | null } {
    let qty = ZERO, notional = ZERO, size = ZERO;
    for (const l of this.rec.recoveryLots) {
      qty = l.side === "buy" ? qty.plus(l.qty) : qty.minus(l.qty);
      size = size.plus(l.qty);
      notional = notional.plus(new D(l.qty).times(l.price));
    }
    return { qty, avg: size.isZero() ? null : notional.div(size) };
  }

  private recoveryPositionText(): string {
    const { qty, avg } = this.recoveryPosition();
    if (qty.isZero()) return "0";
    const n = this.rec.recoveryLots.length;
    return `${qty.gt(0) ? "long" : "short"} ${qty.abs().toFixed()} (${n} lot${n === 1 ? "" : "s"}, avg ${avg!.toSignificantDigits(10).toFixed()})`;
  }

  /** Open recovery lots valued at `price`, after their opening fees. */
  private recoveryUnrealized(price: Dec | null): Dec {
    if (!price) return ZERO;
    let u = ZERO;
    for (const l of this.rec.recoveryLots) {
      const lp = new D(l.price);
      const coins = this.inverse ? new D(l.qty).div(lp) : new D(l.qty);
      u = u.plus(l.side === "buy" ? price.minus(lp).times(coins) : lp.minus(price).times(coins)).minus(l.fee);
    }
    return u;
  }

  /** True when the bot has stopped but some of its orders are still open on the exchange. */
  get hasLeftovers(): boolean {
    return STOPPED.includes(this.rec.status) && this.orders.size > 0;
  }

  /**
   * After a stop, retries cancelling orders that the exchange did not confirm as
   * canceled (e.g. rate limits). Records any fills first; returns how many remain.
   */
  cleanupLeftovers(): Promise<number> {
    return this.serial(async () => {
      if (!this.hasLeftovers) return 0;
      await this.reconcilePending();
      const open = [...this.orders.values()].filter(o => o.exchangeOrderId);
      if (!open.length) return this.orders.size;
      let canceled: Set<string>;
      try {
        const res = await this.adapter.cancel(this.symbol, open.map(o => o.exchangeOrderId!));
        canceled = new Set(res.canceled);
        for (const f of res.failed) this.warn(`Still cannot cancel exchange order ${f.exchangeOrderId}: ${f.error}`);
      } catch (err) {
        this.warn(`Leftover cancel failed: ${message(err)}`);
        return this.orders.size;
      }
      if (this.adapter.live) {
        try { await this.syncFills(false, open); } catch (err) { this.warn(`Fill check failed: ${message(err)}`); }
      }
      let n = 0;
      for (const order of open) {
        if (order.status !== "open" || !canceled.has(order.exchangeOrderId!)) continue;
        order.status = "canceled";
        this.orders.delete(order.id);
        await this.store.updateOrder(order.id, { status: "canceled" });
        n++;
      }
      if (n) this.info(`Canceled ${n} leftover order(s) on the exchange after the stop`);
      if (!this.orders.size && this.rec.statusReason?.includes("WARNING")) {
        this.rec.statusReason = `${this.rec.statusReason.split(" WARNING:")[0]} (leftover orders canceled afterwards).`;
        await this.store.updateBot(this.id, { statusReason: this.rec.statusReason });
      }
      return this.orders.size;
    });
  }

  // ── View ─────────────────────────────────────────────────────────────

  view(): BotView {
    const price = this.rec.lastPrice ? new D(this.rec.lastPrice) : null;
    const open = [...this.orders.values()].sort((a, b) => b.level - a.level);
    const targets = open.filter(o => o.role === "target");
    let unrealized = ZERO;
    if (price) {
      for (const t of targets) {
        const contracts = new D(t.qty).minus(t.filledQty);
        const ref = new D(t.refPrice ?? t.price);
        const qty = this.inverse ? contracts.div(ref) : contracts;
        unrealized = unrealized.plus(t.side === "sell" ? price.minus(ref).times(qty) : ref.minus(price).times(qty));
      }
    }
    const recoveryOn = this.isBasket && (hasRecovery(this.rec.config) || this.rec.recoveryRtps > 0 || this.rec.recoveryLots.length > 0);
    const recoveryUnrealized = this.recoveryUnrealized(price);
    // Recovery PnL is already after its own fees (kept out of this.rec.fees).
    const net = new D(this.rec.realizedPnl).plus(this.rec.squareoffPnl).plus(unrealized).minus(this.rec.fees)
      .plus(this.rec.recoveryPnl).plus(recoveryUnrealized);
    const rpos = this.recoveryPosition();
    const avg = (s: { qty: Dec; notional: Dec }) => (s.qty.isZero() ? null : s.notional.div(s.qty).toSignificantDigits(12).toFixed());
    return {
      id: this.id, config: { ...this.rec.config }, accountName: this.accountName,
      status: this.rec.status, statusReason: this.rec.statusReason,
      lastPrice: this.rec.lastPrice, lastPriceAt: this.lastPriceAt,
      entryFilledQty: this.rec.entryFilledQty, openExposure: this.openExposure().toFixed(), roundtrips: this.rec.roundtrips,
      realizedPnl: this.rec.realizedPnl, squareoffPnl: this.rec.squareoffPnl,
      recovery: recoveryOn ? {
        rtps: this.rec.recoveryRtps, pnl: this.rec.recoveryPnl, lots: this.rec.recoveryLots.map(l => ({ ...l })),
        position: rpos.qty.toFixed(), avgPrice: rpos.avg ? rpos.avg.toSignificantDigits(12).toFixed() : null,
        unrealizedPnl: recoveryUnrealized.toDecimalPlaces(12).toFixed(),
      } : null,
      basket: this.isBasket ? {
        count: basketCount(this.rec.config), qty: this.basketQty().toSignificantDigits(12).toFixed(),
        closed: this.basket ? this.basket.index - (this.basket.status === "closed" ? 0 : 1) : 0,
        current: this.basket ? basketView(this.basket) : null,
        sides: this.sided && this.basket ? {
          upClose: new D(this.basket.startPrice).plus(this.closeDistance("up")).toFixed(),
          downClose: new D(this.basket.startPrice).minus(this.closeDistance("down")).toFixed(),
          upKind: kindOfDirection("up", this.basket.trend), downKind: kindOfDirection("down", this.basket.trend),
          favourQty: sideMaxQty(this.rec.config, "favour"), unfavourQty: sideMaxQty(this.rec.config, "unfavour"),
          upExposure: this.openExposure("up").toFixed(), downExposure: this.openExposure("down").toFixed(),
        } : null,
      } : null,
      unrealizedPnl: unrealized.toFixed(), fees: this.rec.fees, netPnl: net.toFixed(),
      activeLevels: this.levels.length,
      openEntries: open.filter(o => o.role === "entry").map(orderView),
      openTargets: targets.map(orderView),
      recentRoundtrips: this.recentRoundtrips.map(r => ({
        entryOrderId: r.entryOrderId, targetOrderId: r.targetOrderId, level: r.level, entrySide: r.entrySide, entryPrice: r.entryPrice, exitPrice: r.exitPrice, qty: r.qty, pnl: r.pnl, time: r.time,
      })),
      recentFills: this.recentFills.slice(0, 50).map(f => ({
        id: f.id, orderId: f.orderId, level: f.level, role: f.role, side: f.side, price: f.price, qty: f.qty, fee: f.fee, time: f.time,
      })),
      fillSummary: {
        buyCount: this.summary.buy.count, sellCount: this.summary.sell.count,
        buyQty: this.summary.buy.qty.toFixed(), sellQty: this.summary.sell.qty.toFixed(),
        avgBuy: avg(this.summary.buy), avgSell: avg(this.summary.sell),
      },
      events: this.events.slice(0, 30),
      createdAt: this.rec.createdAt, stoppedAt: this.rec.stoppedAt,
    };
  }

  // ── Logging ──────────────────────────────────────────────────────────

  private info(msg: string) { this.event("info", msg); }
  private warn(msg: string) {
    if (msg === this.lastWarn) return; // avoid flooding on repeated network errors
    this.lastWarn = msg;
    this.event("warn", msg);
  }
  private event(level: EventView["level"], msg: string) {
    const time = Date.now();
    this.events = [{ time, level, message: msg }, ...this.events].slice(0, 30);
    this.store.insertEvent({ botId: this.id, level, message: msg, time }).catch(() => undefined);
  }
}

function orderView(o: OrderRecord): OrderView {
  return {
    id: o.id, level: o.level, side: o.side, role: o.role, price: o.price, qty: o.qty, filledQty: o.filledQty,
    status: o.status, refPrice: o.refPrice, parentOrderId: o.parentOrderId, createdAt: o.createdAt,
  };
}

export function basketView(b: BasketRecord): BasketView {
  return {
    index: b.index, status: b.status, startPrice: b.startPrice, startZone: b.startZone, endPrice: b.endPrice, endZone: b.endZone,
    reason: b.reason, roundtrips: b.roundtrips, rtpPnl: b.rtpPnl, squareoffSide: b.squareoffSide, squareoffQty: b.squareoffQty,
    squareoffPrice: b.squareoffPrice, squareoffPnl: b.squareoffPnl, carryInSide: b.carryInSide, carryInQty: b.carryInQty,
    trend: b.trend, kind: b.kind,
    recoveryAction: b.recoveryAction === "sending" ? null : b.recoveryAction, recoverySide: b.recoverySide,
    recoveryQty: b.recoveryQty, recoveryPrice: b.recoveryPrice, recoveryPnl: b.recoveryPnl,
    startedAt: b.startedAt, closedAt: b.closedAt,
  };
}

export function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
