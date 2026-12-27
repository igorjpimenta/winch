// Core dispatch: route lifecycle rows to wake admissions, then admit offers
// under per-harness and global caps. The harness accepts an offer; only the
// winner starts a session. Item status remains the work acknowledgement.

import { pickConsumer } from "./delivery.js";
import { collectRoutes, add } from "./routes.js";
import { recover, trimOffers } from "./recover.js";

export { recover };

const RELEASING_STATUSES = new Set(["done", "cancelled", "blocked", "backlog", "review"]);
export function routesForEvent(ev) {
  const out = [];
  const item = ev?.item;
  if (!item?.id) return out;
  collectRoutes(out, ev, item);
  for (const u of ev?.unblocked ?? []) {
    add(out, { itemId: u.id, kind: "task", agent: u.assigned, harness: u.assigneeHarness, reason: "unblocked" });
  }
  const seen = new Set();
  return out.filter((r) => {
    const key = `${r.itemId}\0${r.kind}\0${r.harness}\0${r.agentId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function observe(store, ev, at = Date.now()) {
  const item = ev?.item;
  if (item?.id) {
    const harness = item.assigneeHarness ?? ev.storyAssigneeHarness ?? ev.epicAssigneeHarness ?? "*";
    if (item.status === "in_progress") {
      store.admission.activate(item.id, harness, at);
    // `ready` is not generally releasing: assignment to ready is the wake.
    } else if (RELEASING_STATUSES.has(item.status) ||
               (item.status === "ready" && (ev.kind === "task.released" || ev.kind === "gate.resolved"))) {
      // A duplicate event must not release the row that event just admitted.
      store.admission.release(item.id, item.status, at, ev.id ?? null);
    }
  }
  const routes = routesForEvent(ev);
  for (const route of routes) {
    store.admission.enqueue({ ...route, eventId: ev.id ?? null, at });
  }
  return routes;
}

export function tick(store, { at = Date.now(), reachable = [], config = store.config } = {}) {
  store.admission.expire({
    at,
    offerMs: config.dispatchOfferMs,
    baseBackoffMs: config.dispatchOfferBackoffMs,
    maxBackoffMs: config.dispatchOfferMaxBackoffMs,
    maxAttempts: config.dispatchOfferMaxAttempts,
  });
  const offered = [];
  const harnesses = [...new Set(reachable)].filter(Boolean).sort();
  for (const harness of harnesses) trimOffers(store, harness, at, config);
  let globalUsed = store.admission.globalSlotCount();
  for (const harness of harnesses) {
    let harnessUsed = store.admission.slotCount(harness);
    for (const row of store.admission.queued(harness, at)) {
      if (harnessUsed >= config.dispatchHarnessMax || globalUsed >= config.dispatchGlobalMax) break;
      const next = store.admission.markOffered(row.id, at, {
        pickActive: (attemptNo) => pickConsumer(store, { ...row, attempt_no: attemptNo }),
        leaseMs: config.dispatchConsumerTtlMs,
      });
      if (!next) continue;
      store.admission.setParentCursor(next.item_id, at);
      offered.push(next);
      harnessUsed++;
      globalUsed++;
    }
  }
  return offered;
}
