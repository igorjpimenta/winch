import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { trimOffers, recover } from "../../../../src/dispatch/recover.js";

function setup(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-recover-"));
  const store = createStore({ dbPath: path.join(dir, "store.sqlite") });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test("trimOffers returns the offers in offer order with slot totals", (t) => {
  const store = setup(t);
  const config = { dispatchHarnessMax: 4, dispatchGlobalMax: 8 };
  const caps = trimOffers(store, "codex", 1000, config);
  assert.deepEqual(caps.keptOffers, []);
  assert.equal(caps.activeHarness, 0);
  assert.equal(caps.activeGlobal, 0);
});

test("recover without mutate reports caps and does not enqueue admissions", (t) => {
  const store = setup(t);
  const config = { dispatchHarnessMax: 2, dispatchGlobalMax: 4, dispatchOfferMs: 1000 };
  const result = recover(store, { harness: "codex", at: 5000, config });
  assert.deepEqual(result.resume, []);
  assert.deepEqual(result.start, []);
  assert.equal(result.free, 2);
});

test("recover with mutate starts nothing without consumers and returns the same shape", (t) => {
  const store = setup(t);
  const config = { dispatchHarnessMax: 2, dispatchGlobalMax: 4, dispatchOfferMs: 1000, dispatchConsumerTtlMs: 90000 };
  const result = recover(store, { harness: "codex", at: 5000, config, mutate: true });
  assert.deepEqual(result.resume, []);
  assert.deepEqual(result.start, []);
  assert.equal(typeof result.free, "number");
});
