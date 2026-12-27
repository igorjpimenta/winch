// recover.js — the /dispatch/recover path: resume stranded in-progress
// attempts and re-offer live or queued admissions for one harness, within
// the same per-harness and global caps the pump enforces.

import { readyTasks } from "../readiness.js";
import { pickConsumer } from "./delivery.js";
import { isHuman, startEligible } from "./routes.js";

export function trimOffers(store, harness, at, config) {
  const offered = store.admission.offers(harness)
    .map((row) => store.admission.get(row.id))
    .filter(Boolean)
    .sort((a, b) => (a.offered_at ?? 0) - (b.offered_at ?? 0)
      || (a.attempt_no ?? 0) - (b.attempt_no ?? 0)
      || String(a.id).localeCompare(String(b.id)));

  const { active, reserved } = store.admission.slots();
  const activeHarness = active.get(harness) ?? 0;
  const activeGlobal = [...active.values()].reduce((n, v) => n + v, 0);
  const reservedGlobal = [...reserved.values()].reduce((n, v) => n + v, 0);
  const otherReserved = Math.max(0, reservedGlobal - offered.length);
  const keep = Math.max(0, Math.min(
    config.dispatchHarnessMax - activeHarness,
    config.dispatchGlobalMax - activeGlobal - otherReserved,
    offered.length,
  ));
  const keptOffers = offered.slice(0, keep);
  for (const row of offered.slice(keep)) store.admission.requeue(row.id, at);
  return { offered, keptOffers, activeHarness, activeGlobal, otherReserved };
}

function expireAdmissions(store, at, config) {
  store.admission.expire({
    at,
    offerMs: config.dispatchOfferMs,
    baseBackoffMs: config.dispatchOfferBackoffMs,
    maxBackoffMs: config.dispatchOfferMaxBackoffMs,
    maxAttempts: config.dispatchOfferMaxAttempts,
  });
}

function resumeRows(store, { harness, consumerId }) {
  return store.resume.rows({ harness, consumerId }).map((r) => ({
    task: store.task.get(r.item_id),
    attemptId: r.attempt_id ?? null,
    attemptKey: r.attempt_id ?? "none",
    attemptNo: r.attempt_no ?? null,
    sessionId: r.session_id ?? null,
    sessionKey: r.session_key ?? null,
    leaseEpoch: r.lease_epoch ?? 0,
    ownerInstance: r.owner_instance ?? null,
    leaseExpiresAt: r.expires_at ?? null,
    consumerId: r.consumer_id ?? null,
    capabilities: store.item.get(r.item_id)?.capabilities ?? [],
    needsRepair: r.attempt_id === null || r.attempt_id === undefined,
  }));
}

function offerCaps(store, { harness, at, config, mutate }) {
  if (mutate) return trimOffers(store, harness, at, config);
  const offered = store.admission.offers(harness)
    .map((row) => store.admission.get(row.id))
    .filter(Boolean)
    .sort((a, b) => (a.offered_at ?? 0) - (b.offered_at ?? 0)
      || (a.attempt_no ?? 0) - (b.attempt_no ?? 0)
      || String(a.id).localeCompare(String(b.id)));
  const slots = store.admission.slots();
  return {
    offered,
    keptOffers: offered,
    activeHarness: slots.active.get(harness) ?? 0,
    activeGlobal: [...slots.active.values()].reduce((n, v) => n + v, 0),
    otherReserved: Math.max(0, [...slots.reserved.values()].reduce((n, v) => n + v, 0) - offered.length),
  };
}

function wakeWindow(store, { consumerId, at, config }) {
  const settleAfter = at - (config.dispatchDeliveryLeaseMs ?? 300000);
  const wakeMax = config.dispatchWakeMax ?? 8;
  const running = store.delivery.runningAdmissionIds({ consumerId, after: settleAfter });
  const liveItems = new Set(
    store.delivery.liveItemIds({ after: settleAfter }),
  );
  const runningForConsumer = consumerId
    ? store.delivery.runningCount(consumerId, { after: settleAfter })
      + store.resume.runningCount(consumerId, { after: settleAfter })
    : 0;
  return { settleAfter, running, liveItems, free: Math.max(0, wakeMax - runningForConsumer) };
}

function collectResume(store, { resumeAll, consumerId, at, mutate, window }) {
  const resume = [];
  for (const row of resumeAll) {
    // A live wake for the item already spawned its child; a resume now would
    // spawn a second one under a different dedupe key on the receiver.
    if (window.liveItems.has(row.task.id)) continue;
    const rowConsumer = row.consumerId ?? consumerId;
    if (store.resume.isRunning(row.task.id, { attemptKey: row.attemptKey, consumerId: rowConsumer, after: window.settleAfter })) continue;
    if (consumerId) {
      if (window.free <= 0) break;
      window.free--;
    }
    resume.push(row);
    if (mutate && consumerId) {
      store.resume.hand({
        itemId: row.task.id,
        attemptKey: row.attemptKey,
        attemptNo: row.attemptNo ?? null,
        consumerId,
        at,
      });
    }
  }
  return resume;
}

function liveRow(store, live, at, config) {
  return {
    admissionId: live.id,
    itemId: live.item_id,
    attemptNo: live.attempt_no ?? null,
    kind: live.kind,
    agent: live.agent_id,
    harness: live.harness,
    eventId: live.event_id ?? null,
    offerExpiresAt: (live.offered_at ?? at) + config.dispatchOfferMs,
    activeConsumerId: live.active_consumer_id ?? null,
    leaseEpoch: live.lease_epoch ?? 0,
    capabilities: store.item.get(live.item_id)?.capabilities ?? [],
    status: live.status,
  };
}

function collectStarts(store, { harness, consumerId, at, config, mutate, window, caps }) {
  const start = [];
  for (const live of caps.keptOffers) {
    if (consumerId && live.active_consumer_id && live.active_consumer_id !== consumerId) continue;
    if (window.running.has(live.id)) continue;
    if (!startEligible(store, live.item_id, harness)) continue;
    if (consumerId) {
      if (window.free <= 0) continue;
      window.free--;
    }
    start.push(liveRow(store, live, at, config));
    // Handing a row over in this response starts its child: mark it running
    // so the pump does not post a second wake for it.
    if (mutate && consumerId) {
      store.delivery.markRunning({ admissionId: live.id, attemptNo: live.attempt_no ?? null, consumerId, at });
    }
  }
  return start;
}

function capacityLeft(config, caps) {
  const usedHarness = caps.activeHarness + caps.keptOffers.length;
  const usedGlobal = caps.activeGlobal + caps.otherReserved + caps.keptOffers.length;
  return Math.max(0, Math.min(
    (config.dispatchHarnessMax ?? 8) - usedHarness,
    (config.dispatchGlobalMax ?? 16) - usedGlobal,
  ));
}

function offeredRow(store, next, at, config) {
  return {
    admissionId: next.id,
    itemId: next.item_id,
    attemptNo: next.attempt_no ?? null,
    kind: next.kind,
    agent: next.agent_id,
    harness: next.harness,
    eventId: next.event_id ?? null,
    offerExpiresAt: at + config.dispatchOfferMs,
    activeConsumerId: next.active_consumer_id ?? null,
    leaseEpoch: next.lease_epoch ?? 0,
    capabilities: store.item.get(next.item_id)?.capabilities ?? [],
    status: "offered",
  };
}

function admitQueued(store, { harness, consumerId, at, config, mutate, window, start, free }) {
  if (!mutate) return free;
  for (const row of store.admission.queued(harness, at)) {
    if (free <= 0 || (consumerId && window.free <= 0)) break;
    if (!startEligible(store, row.item_id, harness)) continue;
    const next = store.admission.markOffered(row.id, at, {
      pickActive: (attemptNo) => pickConsumer(store, { ...row, attempt_no: attemptNo }),
      leaseMs: config.dispatchConsumerTtlMs,
    });
    if (!next) continue;
    start.push(offeredRow(store, next, at, config));
    if (consumerId) {
      window.free--;
      store.delivery.markRunning({ admissionId: next.id, attemptNo: next.attempt_no ?? null, consumerId, at });
    }
    free--;
  }
  return free;
}

function readyClaimable(store, candidate, harness) {
  const agent = candidate.task.assignee_agent;
  if (!agent || isHuman(agent, candidate.task.assignee_harness)) return false;
  // readyTasks applies its harness filter only when agentId is set, and
  // recover passes harness alone — without this, another harness's ready
  // task would be re-admitted under the caller's harness.
  if (candidate.task.assignee_harness !== harness) return false;
  return store.admission.live(candidate.task.id, harness) === null;
}

// A ready task whose last admission expired is otherwise dormant: only a new
// item event would enqueue it again. Recovery is the restart path, so it
// re-admits ready assigned work for this harness within the same caps.
function admitReady(store, { harness, consumerId, at, config, mutate, window, start, free }) {
  if (!mutate) return free;
  for (const candidate of readyTasks(store, { harness, ignoreCapabilities: true, limit: free + 1 })) {
    if (free <= 0 || (consumerId && window.free <= 0)) break;
    if (!readyClaimable(store, candidate, harness)) continue;
    const queued = store.admission.enqueue({ kind: "task", itemId: candidate.task.id, harness, agentId: candidate.task.assignee_agent, at });
    if (!queued) continue;
    const next = store.admission.markOffered(queued.id, at, {
      pickActive: (attemptNo) => pickConsumer(store, { ...queued, attempt_no: attemptNo }),
      leaseMs: config.dispatchConsumerTtlMs,
    });
    if (!next) continue;
    start.push(offeredRow(store, next, at, config));
    if (consumerId) {
      window.free--;
      store.delivery.markRunning({ admissionId: next.id, attemptNo: next.attempt_no ?? null, consumerId, at });
    }
    free--;
  }
  return free;
}

export function recover(store, { harness, consumerId = null, at = Date.now(), config = store.config, mutate = false } = {}) {
  if (mutate) expireAdmissions(store, at, config);
  const resumeAll = resumeRows(store, { harness, consumerId });
  const caps = offerCaps(store, { harness, at, config, mutate });
  const window = wakeWindow(store, { consumerId, at, config });
  const resume = collectResume(store, { resumeAll, consumerId, at, mutate, window });
  if (mutate) store.resume.prune({ at });
  const start = collectStarts(store, { harness, consumerId, at, config, mutate, window, caps });
  let free = capacityLeft(config, caps);
  free = admitQueued(store, { harness, consumerId, at, config, mutate, window, start, free });
  free = admitReady(store, { harness, consumerId, at, config, mutate, window, start, free });
  return { resume, start: consumerId ? start.filter((row) => row.activeConsumerId === consumerId) : start, free };
}
