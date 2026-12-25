import assert from "node:assert/strict";
import test from "node:test";

import {
  estimateJsonBytes,
  SNAPSHOT_TAIL_BUDGET,
  trimTurnsTailByBudget,
} from "../src/runtime/agents/timeline-budget.js";

function makeTurn(seq: number, itemCount: number, payloadCharsPerItem: number) {
  const payload = "x".repeat(payloadCharsPerItem);
  return {
    id: `turn_${seq}`,
    seq,
    items: Array.from({ length: itemCount }, (_, i) => ({
      id: `item_${seq}_${i}`,
      seq: i,
      type: "tool",
      output: payload,
    })),
  };
}

test("trimTurnsTailByBudget keeps all short turns untouched when within budget", () => {
  const turns = Array.from({ length: 12 }, (_, i) => makeTurn(i + 1, 2, 120));
  const res = trimTurnsTailByBudget(turns, false, SNAPSHOT_TAIL_BUDGET);
  assert.equal(res.turns.length, 12);
  assert.equal(res.has_more, false);
});

test("trimTurnsTailByBudget caps large agentic sessions by item count and marks has_more=true", () => {
  // Simulates a heavy session where older turns contain 100+ tool items each while the newest 5 turns are lighter.
  const turns = [
    makeTurn(90, 112, 1500),
    makeTurn(91, 49, 1500),
    makeTurn(92, 59, 1500),
    makeTurn(93, 137, 1500),
    makeTurn(94, 12, 800),
    makeTurn(95, 7, 800),
    makeTurn(96, 5, 400),
    makeTurn(97, 5, 600),
    makeTurn(98, 9, 600),
  ];
  const res = trimTurnsTailByBudget(turns, false, SNAPSHOT_TAIL_BUDGET);
  assert.deepEqual(
    res.turns.map((t) => t.seq),
    [94, 95, 96, 97, 98],
  );
  assert.equal(res.has_more, true);
});

test("trimTurnsTailByBudget caps by byte budget even when item counts are small", () => {
  const turns = [
    makeTurn(1, 2, 100_000),
    makeTurn(2, 2, 100_000),
    makeTurn(3, 2, 100_000),
  ];
  const res = trimTurnsTailByBudget(turns, false, { maxItems: 120, maxBytes: 256 * 1024 });
  assert.deepEqual(
    res.turns.map((t) => t.seq),
    [3],
  );
  assert.equal(res.has_more, true);
});

test("trimTurnsTailByBudget always keeps at least the newest single turn even if it exceeds budget", () => {
  const turns = [
    makeTurn(1, 5, 1000),
    makeTurn(2, 400, 2000),
  ];
  const res = trimTurnsTailByBudget(turns, false, SNAPSHOT_TAIL_BUDGET);
  assert.deepEqual(
    res.turns.map((t) => t.seq),
    [2],
  );
  assert.equal(res.has_more, true);

  const single = trimTurnsTailByBudget([makeTurn(1, 400, 2000)], false, SNAPSHOT_TAIL_BUDGET);
  assert.equal(single.turns.length, 1);
  assert.equal(single.has_more, false);
});

test("estimateJsonBytes stops early once the limit is exceeded", () => {
  const huge = Array.from({ length: 1000 }, () => "a".repeat(5000));
  const est = estimateJsonBytes(huge, 1024);
  assert.ok(est > 1024 && est < 20_000, `expected early-exit estimate, got ${est}`);
});
