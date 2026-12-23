import { test } from "node:test";
import assert from "node:assert/strict";
import { createToastQueue, TOAST_DURATIONS } from "../../../../../../../../plugins/server/tui/winch/src/state/toasts.ts";

test("toast queue coalesces identical signatures, counts repeats, refreshes expiry and caps visible", () => {
  let t = 1000;
  const q = createToastQueue({ now: () => t, maxVisible: 2 });
  q.push({ kind: "success", message: "Saved", signature: "save" });
  q.push({ kind: "success", message: "Saved", signature: "save" });
  let snap = q.snapshot();
  assert.equal(snap.visible.length, 1);
  assert.equal(snap.visible[0].count, 2);
  assert.equal(snap.visible[0].expiresAt, 1000 + TOAST_DURATIONS.success);
  t = 2000;
  q.push({ kind: "success", message: "Saved 2", signature: "save" });
  snap = q.snapshot();
  assert.equal(snap.visible[0].count, 3);
  assert.equal(snap.visible[0].message, "Saved 2");
  assert.equal(snap.visible[0].expiresAt, 2000 + TOAST_DURATIONS.success);
  q.push({ kind: "info", message: "Info", signature: "i1" });
  q.push({ kind: "warning", message: "Warn", signature: "w1", durationMs: 6000 });
  q.push({ kind: "info", message: "Queued", signature: "i2" });
  snap = q.snapshot();
  assert.equal(snap.visible.length, 2);
  assert.equal(snap.pending.length, 2);
  assert.equal(snap.visible[1].durationMs, 4000);
  assert.equal(snap.pending[0].durationMs, 6000);
  // expire first two visible at 7000 (Saved expired at 6000, Info at 7000); pending promoted in order
  t = 7000;
  const expired = q.tick();
  assert.equal(expired.length, 2);
  snap = q.snapshot();
  assert.equal(snap.visible.length, 2);
  assert.equal(snap.pending.length, 0);
  assert.deepEqual(snap.visible.map((x) => x.signature), ["w1", "i2"]);
});

test("dismiss removes visible or pending and promotes pending; clear empties all", () => {
  let t = 0;
  const q = createToastQueue({ now: () => t, maxVisible: 1 });
  const a = q.push({ kind: "info", message: "A", durationMs: 100 });
  const b = q.push({ kind: "info", message: "B", durationMs: 100 });
  assert.equal(q.snapshot().visible[0].id, a.id);
  assert.equal(q.snapshot().pending[0].id, b.id);
  assert.equal(q.dismiss(a.id).id, a.id);
  assert.equal(q.snapshot().visible[0].id, b.id);
  assert.equal(q.dismiss(b.id).id, b.id);
  assert.equal(q.snapshot().visible.length, 0);
  q.push({ kind: "warning", message: "C" });
  assert.equal(q.clear().length, 1);
  assert.equal(q.snapshot().visible.length, 0);
  assert.equal(q.nextExpiry(), null);
  assert.equal(q.formatToast({ count: 2, message: "X" }), "X ×2");
});
