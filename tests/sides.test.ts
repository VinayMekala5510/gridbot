import assert from "node:assert/strict";
import { test } from "node:test";
import Decimal from "decimal.js";
import { GridBot } from "../src/server/engine/grid";
import { BotManager } from "../src/server/engine/manager";
import { PaperAdapter } from "../src/server/exchanges/paper";
import { MemoryStore } from "../src/server/store/memory";
import type { BotConfig } from "../src/shared/types";

// Entry 100, basket distance 2 (Unfavour 4), 4 steps. Favour: spread 0.5, target 0.4, Qty 1 (limit 4 × 1 = 4).
// Unfavour: spread 1, target 0.8, Qty 1 (limit 4 × 1 = 4).
const base: BotConfig = {
  name: "fav", exchange: "hyperliquid", mode: "paper", accountId: null, symbol: "BTC",
  spread: "0.5", targetSpread: "0.4", steps: 4, stepQty: "1", mmQty: "8",
  upperLimit: "130", lowerLimit: "70", entryPrice: "100",
  gridModel: "basket-grid", totalDistance: "20", basketDistance: "2",
  favourSpread: "0.5", favourTargetSpread: "0.4",
  unfavourSpread: "1", unfavourTargetSpread: "0.8",
  favourStepQty: "1", unfavourStepQty: "1",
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
    open: () => store.orders.filter(o => o.status === "open"),
    baskets: () => [...store.baskets].sort((a, b) => a.index - b.index),
    route: () => [...store.baskets].sort((a, b) => a.index - b.index).filter(b => b.status === "closed")
      .map(b => `${b.startZone} → ${b.endZone} [${b.kind === "favour" ? "Favour" : "Unfavour 2x"}]`),
  };
}

test("your example: Start → UB1 → UB2 → UB3 [Favour], UB3 → UB1 [Unfavour 2x], UB1 → Start [Favour], Start → UB2 [Unfavour 2x]", async () => {
  const { at, route, bot } = await setup();
  await at(100, 102);       // first basket: Favour both ways, +1× → UB1
  await at(104);            // continuing up: Favour 1× → UB2
  await at(106);            // → UB3
  await at(104);            // reversing down: 2× needed, only 2 moved → no close
  assert.equal(route().length, 3);
  await at(102);            // 4 down → UB1, Unfavour 2×
  await at(100);            // continuing down: Favour 1× → Start
  await at(101, 102);       // reversing up: 2 moved → no close yet
  assert.equal(route().length, 5);
  await at(104);            // 4 up → UB2, Unfavour 2×
  assert.deepEqual(route(), [
    "Start → UB1 [Favour]",
    "UB1 → UB2 [Favour]",
    "UB2 → UB3 [Favour]",
    "UB3 → UB1 [Unfavour 2x]",
    "UB1 → Start [Favour]",
    "Start → UB2 [Unfavour 2x]",
  ]);
  assert.equal(bot.rec.status, "running");
});

test("each side uses its own spread and target spread (previous basket went up)", async () => {
  const { at, open, bot } = await setup();
  await at(100, 102); // basket 2 starts at 102, trend up
  const entries = open().filter(o => o.role === "entry").map(o => `${o.side} ${o.price}`).sort();
  // Up side Favour (spread 0.5): sells 102.5, 103, 103.5. Down side Unfavour (spread 1): buys 101, 100, 99.
  assert.deepEqual(entries, ["buy 100", "buy 101", "buy 99", "sell 102.5", "sell 103", "sell 103.5"]);
  await at(101); // buy 101 fills → its target uses the Unfavour target spread 0.8
  const target = open().find(o => o.role === "target")!;
  assert.equal(target.side, "sell");
  assert.equal(target.price, "101.8");
  const sides = bot.view().basket?.sides!;
  assert.equal(sides.upKind, "favour");
  assert.equal(sides.downKind, "unfavour");
  assert.equal(sides.upClose, "104");    // +1×
  assert.equal(sides.downClose, "98");   // −2×
  assert.equal(sides.downExposure, "1");
});

test("a reversal that turns back inside the 2× basket closes as Favour when it reaches +1×", async () => {
  const { at, route } = await setup();
  await at(100, 102, 104, 106); // three Favour baskets up; basket 4 starts at 106 (UB3), trend up
  await at(104.5);              // dips 1.5 (needs 4 to close down)
  await at(108);                // back up: +2 = Favour 1× → UB4
  assert.equal(route().at(-1), "UB3 → UB4 [Favour]");
});

test("each side has its own qty limit: the Unfavour side full squares the basket off", async () => {
  const { at, baskets, bot } = await setup({ steps: 2 });
  await at(100, 102);  // basket 2: trend up, down side is Unfavour with limit 2 steps × 1 = 2
  await at(100);       // Unfavour buys at 101 and 100 fill → 2 = Unfavour limit → full (only −2 of the −4 needed)
  const b2 = baskets()[1];
  assert.equal(b2.status, "closed");
  assert.equal(b2.reason, "qty_full");
  assert.equal(b2.kind, "unfavour");     // the price moved down, against the trend
  assert.equal(baskets()[2].trend, "down");
  assert.equal(bot.rec.status, "running");
});

test("the basket's direction survives a restart", async () => {
  const store = new MemoryStore();
  const first = await setup({}, store);
  await first.at(100, 102); // basket 2 trend up
  first.bot.suspend();
  const again = new GridBot(store.bots[0], store, first.adapter, { tickMs: 60_000 });
  await again.load();
  const sides = again.view().basket?.sides!;
  assert.equal(again.view().basket?.current?.trend, "up");
  assert.equal(sides.downKind, "unfavour");
  assert.equal(sides.downClose, "98");
});

test("Favour/Unfavour settings are checked before the bot starts", async () => {
  const store = new MemoryStore();
  const manager = new BotManager(store, { adapterFactory: () => new PaperAdapter(async () => new Decimal(100)) });
  await manager.init();
  const input = { ...base, spread: "", targetSpread: "", mmQty: "" };
  try {
    await assert.rejects(manager.createBot({ ...input, name: "a", unfavourStepQty: null }), /Unfavour Per Step Qty is required/u);
    await assert.rejects(manager.createBot({ ...input, name: "a2", favourStepQty: "0" }), /Favour Per Step Qty must be greater than 0/u);
    await assert.rejects(manager.createBot({ ...input, name: "b", favourSpread: "2" }), /Favour spread 2 must be smaller than the basket distance 2/u);
    await assert.rejects(manager.createBot({ ...input, name: "c", unfavourSpread: "4" }), /Unfavour spread 4 must be smaller than 2 × basket distance \(4\)/u);
    const id = await manager.createBot({ ...input, name: "ok" });
    const v = (await manager.snapshot()).bots.find(b => b.id === id)!;
    assert.equal(v.config.spread, "0.5");   // mirrors the Favour spread
    assert.equal(v.config.mmQty, "8");      // Favour limit 4 + Unfavour limit 4
    assert.equal(v.basket?.sides?.upKind, "favour");
    assert.equal(v.basket?.sides?.downKind, "favour"); // first basket: Favour both ways
    await manager.stopBot(id);
  } finally {
    manager.shutdown();
  }
});

test("each side places its own order size: Favour 1, Unfavour 0.5", async () => {
  const { at, open, bot } = await setup({ unfavourStepQty: "0.5" });
  await at(100);
  // First basket is Favour both ways → every entry is 1.
  assert.deepEqual([...new Set(open().filter(o => o.role === "entry").map(o => o.qty))], ["1"]);
  await at(102); // basket 2: trend up → up side Favour (1), down side Unfavour (0.5)
  const sizes = Object.fromEntries(["buy", "sell"].map(s => [s, [...new Set(open().filter(o => o.role === "entry" && o.side === s).map(o => o.qty))]]));
  assert.deepEqual(sizes, { sell: ["1"], buy: ["0.5"] });
  await at(101); // an Unfavour buy fills → its target has the same 0.5 size
  const target = open().find(o => o.role === "target")!;
  assert.equal(target.qty, "0.5");
  assert.equal(bot.view().basket?.sides?.downExposure, "0.5");
});

test("Unfavour limit = Steps × Unfavour Per Step Qty: 2 steps × 0.5 is full after two fills", async () => {
  const { at, baskets } = await setup({ steps: 2, unfavourStepQty: "0.5" });
  await at(100, 102);
  await at(101);       // one Unfavour buy (0.5): room for one more
  assert.equal(baskets()[1].status, "open");
  await at(100);       // second Unfavour buy → 1 = Unfavour limit → full
  assert.equal(baskets()[1].reason, "qty_full");
  assert.equal(baskets()[1].squareoffQty, "1");
});

test("basket limits are worked out as Steps × each side's Qty", async () => {
  const store = new MemoryStore();
  const manager = new BotManager(store, { adapterFactory: () => new PaperAdapter(async () => new Decimal(100)) });
  await manager.init();
  const input = { ...base, spread: "", targetSpread: "", mmQty: "", stepQty: "" };
  try {
    await assert.rejects(manager.createBot({ ...input, name: "y", favourStepQty: null }), /Favour Per Step Qty is required/u);
    // Old max-qty values sent by a stale form are ignored: the limit always comes from the formula.
    const id = await manager.createBot({ ...input, name: "ok", unfavourStepQty: "0.5", favourQty: "99", unfavourQty: "0.1" });
    const v = (await manager.snapshot()).bots.find(b => b.id === id)!;
    assert.equal(v.config.stepQty, "1"); // mirrors the Favour Per Step Qty
    assert.equal(v.config.unfavourStepQty, "0.5");
    assert.equal(v.basket?.sides?.favourQty, "4");   // 4 steps × 1
    assert.equal(v.basket?.sides?.unfavourQty, "2"); // 4 steps × 0.5
    assert.equal(v.config.favourQty, "4");
    assert.equal(v.config.unfavourQty, "2");
    assert.equal(v.config.mmQty, "6");
    await manager.stopBot(id);
  } finally {
    manager.shutdown();
  }
});
