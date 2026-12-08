import assert from "node:assert/strict";
import { test } from "node:test";
import Decimal from "decimal.js";
import { GridBot } from "../src/server/engine/grid";
import { BotManager } from "../src/server/engine/manager";
import { PaperAdapter } from "../src/server/exchanges/paper";
import { MemoryStore } from "../src/server/store/memory";
import { botStoppedMessage } from "../src/server/telegram";
import type { BotConfig } from "../src/shared/types";

// Favour/Unfavour basket-grid: entry 100, basket distance 2 (Unfavour 4), Recovery Quantity 1.
const base: BotConfig = {
  name: "rec", exchange: "hyperliquid", mode: "paper", accountId: null, symbol: "BTC",
  spread: "0.5", targetSpread: "0.4", steps: 4, stepQty: "1", mmQty: "8",
  upperLimit: "130", lowerLimit: "70", entryPrice: "100",
  gridModel: "basket-grid", totalDistance: "20", basketDistance: "2",
  favourSpread: "0.5", favourTargetSpread: "0.4", favourStepQty: "1",
  unfavourSpread: "1", unfavourTargetSpread: "0.8", unfavourStepQty: "1",
  recoveryQty: "1", maxRecoveryLots: null,
};

async function setup(overrides: Partial<BotConfig> = {}, store = new MemoryStore()) {
  let price = new Decimal(100);
  const adapter = new PaperAdapter(async () => price);
  const rec = await store.createBot({ ...base, ...overrides }, "idle");
  const bot = new GridBot(rec, store, adapter, { tickMs: 60_000 });
  await bot.load();
  return {
    store, bot, adapter,
    at: async (...ps: number[]) => { for (const p of ps) { price = new Decimal(p); await bot.tick(); } },
    baskets: () => [...store.baskets].sort((a, b) => a.index - b.index),
    recoveryOrders: () => store.orders.filter(o => o.role === "recovery").map(o => `${o.side} ${o.filledQty} @ ${o.price}`),
    lots: () => bot.view().recovery!.lots.map(l => `${l.side} ${l.qty} @ ${l.price} (#${l.basket})`),
  };
}

test("your example: up closes sell one lot each; each reversal basket buys back ONE lot (2× Unfavour too)", async () => {
  const { at, bot, lots, recoveryOrders } = await setup();
  await at(100, 102);   // Start → UB1: sell lot @102
  await at(104);        // UB1 → UB2: sell lot @104
  await at(106);        // UB2 → UB3: sell lot @106 → short 3
  assert.deepEqual(lots(), ["sell 1 @ 102 (#1)", "sell 1 @ 104 (#2)", "sell 1 @ 106 (#3)"]);
  assert.equal(bot.view().recovery!.position, "-3");

  await at(104);        // only 2 down: the 2× Unfavour basket is not closed yet → no trade
  await at(102);        // UB3 → UB1 (2× Unfavour): buys back ONLY the last lot (sold @106) → +4
  let r = bot.view().recovery!;
  assert.equal(r.rtps, 1);
  assert.equal(r.pnl, "4");
  assert.equal(r.position, "-2");

  await at(100);        // UB1 → Start (1× Favour): buys back the next lot (sold @104) → +4
  r = bot.view().recovery!;
  assert.equal(r.rtps, 2);
  assert.equal(r.pnl, "8");
  assert.deepEqual(lots(), ["sell 1 @ 102 (#1)"]);

  await at(98);         // Start → LB1: still short → buys back the last short lot (sold @102) → +4, position 0
  assert.equal(bot.view().recovery!.position, "0");
  await at(96);         // LB1 → LB2: position 0 → buy (long) a lot @96
  assert.deepEqual(lots(), ["buy 1 @ 96 (#7)"]); // basket #7 = LB1 → LB2
  await at(98, 100);    // LB2 → Start (2× Unfavour up): sells back the long lot @100 → +4
  r = bot.view().recovery!;
  assert.equal(r.rtps, 4);
  assert.equal(r.pnl, "16");
  assert.equal(r.position, "0");
  assert.deepEqual(recoveryOrders(), [
    "sell 1 @ 102", "sell 1 @ 104", "sell 1 @ 106", "buy 1 @ 102", "buy 1 @ 100", "buy 1 @ 98", "buy 1 @ 96", "sell 1 @ 100",
  ]);
  assert.equal(bot.rec.status, "running");
});

test("each basket records its recovery trade for the Basket Route", async () => {
  const { at, baskets } = await setup();
  await at(100, 102, 104, 106, 102);
  const b = baskets();
  assert.deepEqual(b.slice(0, 4).map(x => [x.recoveryAction, x.recoverySide, x.recoveryQty, x.recoveryPrice, x.recoveryPnl]), [
    ["open", "sell", "1", "102", null],
    ["open", "sell", "1", "104", null],
    ["open", "sell", "1", "106", null],
    ["close", "buy", "1", "102", "4"],
  ]);
});

test("a basket closed by qty full also trades: it opens or closes one lot in the direction the price moved", async () => {
  const { at, baskets, bot } = await setup({ steps: 2 });
  await at(100, 102);  // basket 1 full (2 sells) as the price rose → sell a recovery lot
  await at(100);       // basket 2: Unfavour buys fill → qty full while the price fell → buy back that lot
  const [b1, b2] = baskets();
  assert.equal(b2.reason, "qty_full");
  assert.equal(b1.recoveryAction, "open");
  assert.equal(b2.recoveryAction, "close");
  assert.equal(bot.view().recovery!.rtps, 1);
  assert.equal(bot.view().recovery!.position, "0");
});

test("Max Recovery Lots stops new lots, but closing still works", async () => {
  const { at, bot, baskets } = await setup({ maxRecoveryLots: 2 });
  await at(100, 102, 104, 106);
  assert.equal(bot.view().recovery!.position, "-2");          // the 3rd up close opened nothing
  assert.equal(baskets()[2].recoveryAction, null);
  assert.ok(bot.view().events.some(e => /Max Recovery Lots \(2\)/u.test(e.message)));
  await at(104, 102);                                           // 2× down → buys back one lot
  assert.equal(bot.view().recovery!.position, "-1");
});

test("Total Distance stop: no recovery trade, and the open recovery position is left untouched", async () => {
  const { at, bot, store } = await setup({ totalDistance: "5" });
  await at(100, 102, 104);                                     // short 2
  await at(105);                                                // 5 from the entry → square-off and stop
  assert.equal(bot.rec.status, "halted_total_distance");
  assert.equal(store.orders.filter(o => o.role === "recovery").length, 2);
  const r = bot.view().recovery!;
  assert.equal(r.position, "-2");
  assert.equal(r.lots.length, 2);
  assert.equal(r.avgPrice, "103");
  assert.equal(r.unrealizedPnl, "-4");                          // (102 − 105) + (104 − 105)
  assert.ok(!store.orders.some(o => o.role === "recovery" && o.side === "buy"));
});

test("Recovery-grid off (blank quantity): no recovery orders and no recovery block", async () => {
  const { at, bot, store } = await setup({ recoveryQty: null });
  await at(100, 102, 104);
  assert.equal(store.orders.filter(o => o.role === "recovery").length, 0);
  assert.equal(bot.view().recovery, null);
});

test("recovery lots and PnL survive a restart; a restart in the middle of a recovery order stops the bot", async () => {
  const store = new MemoryStore();
  const first = await setup({}, store);
  await first.at(100, 102, 104);
  first.bot.suspend();
  const again = new GridBot(store.bots[0], store, first.adapter, { tickMs: 60_000 });
  await again.load();
  assert.equal(again.view().recovery!.position, "-2");

  // Simulate a crash while the order of the last close was in flight.
  again.suspend();
  const last = [...store.baskets].sort((a, b) => b.index - a.index)[0];
  last.status = "closed"; last.recoveryAction = "sending";
  const third = new GridBot(store.bots[0], store, first.adapter, { tickMs: 60_000 });
  await third.load();
  await third.tick();
  assert.equal(third.rec.status, "error");
  assert.match(third.rec.statusReason ?? "", /middle of the Recovery-grid order/u);
});

test("net PnL includes Recovery RTP PnL and the open lots' unrealized PnL", async () => {
  const { at, bot } = await setup();
  await at(100, 102, 104, 106, 104, 102);
  const v = bot.view();
  const expected = new Decimal(v.realizedPnl).plus(v.squareoffPnl).plus(v.unrealizedPnl).minus(v.fees)
    .plus(v.recovery!.pnl).plus(v.recovery!.unrealizedPnl);
  assert.equal(new Decimal(v.netPnl).toFixed(), expected.toFixed());
});

test("Recovery-grid settings are checked when the bot is added", async () => {
  const store = new MemoryStore();
  let spot = false;
  const manager = new BotManager(store, {
    adapterFactory: () => {
      const a = new PaperAdapter(async () => new Decimal(100));
      return spot ? Object.assign(a, { preflight: async () => undefined }) : a;
    },
  });
  await manager.init();
  const input = { ...base, spread: "", targetSpread: "", mmQty: "", stepQty: "" };
  try {
    await assert.rejects(manager.createBot({ ...input, name: "a", maxRecoveryLots: 0 }), /Max Recovery Lots must be a whole number/u);
    const off = await manager.createBot({ ...input, name: "off", recoveryQty: "0", maxRecoveryLots: 3 });
    const vOff = (await manager.snapshot()).bots.find(b => b.id === off)!;
    assert.equal(vOff.config.recoveryQty, null);
    assert.equal(vOff.config.maxRecoveryLots, null);
    assert.equal(vOff.recovery, null);
    const on = await manager.createBot({ ...input, name: "on", maxRecoveryLots: 3 });
    const vOn = (await manager.snapshot()).bots.find(b => b.id === on)!;
    assert.equal(vOn.config.recoveryQty, "1");
    assert.equal(vOn.config.maxRecoveryLots, 3);
    assert.equal(vOn.recovery?.position, "0");
    const snap = await manager.snapshot();
    assert.equal(snap.totals.recoveryPnl, "0");
    assert.equal(snap.totals.recoveryRtps, 0);
    spot = true;
    await assert.rejects(manager.createBot({ ...input, name: "spot" }), /Recovery-grid needs a venue that can go short/u);
    await manager.stopBot(off);
    await manager.stopBot(on);
  } finally {
    manager.shutdown();
  }
});

test("bot-stopped Telegram message lists the recovery position left open apart from the grid position", () => {
  const msg = botStoppedMessage({
    name: "rec1", symbol: "HYPE", exchangeLabel: "Hyperliquid", mode: "live", gridModel: "basket-grid",
    status: "halted_total_distance", reason: "Total distance reached", rtpPnl: "1", roundtrips: 1,
    squareoffPnl: "-0.5", basketsClosed: 3,
    netPosition: "-2", ordersStillOpen: 0, time: Date.UTC(2026, 11, 8, 10, 0, 0),
    recovery: { position: "-2", lots: 2, avgPrice: "103", rtps: 1, pnl: "4" },
  });
  assert.match(msg, /Grid position: none/u);
  assert.match(msg, /Recovery RTP PnL:<\/b> \+4 \(1 Recovery RTP\)/u);
  assert.match(msg, /Recovery position left open:<\/b> SHORT 2 HYPE \(2 lots, avg 103\)/u);
  assert.match(msg, /close it manually/u);
});
