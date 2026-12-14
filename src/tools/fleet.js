// fleet.js — read-only roster of dispatch executors and known agents.
//
// Executors are the registered dispatch consumers; agents are identities seen
// in sessions, usage, or live assignments. Endpoint URLs and bearers never
// leave this module: a fleet read is a routing view, not a credential dump.

import { ok, err } from "./shared.js";

export function createFleetTools({ store, logger }) {
  return {
    async backlog_fleet(args, identity) {
      const raw = args?.harness;
      if (raw !== undefined && (typeof raw !== "string" || raw.trim() === "")) {
        return err("backlog_fleet: harness must be a non-empty string", "rejected");
      }
      const harness = raw === undefined ? null : raw.trim();
      try {
        const executors = store.webhook.list({ topic: "dispatch", ...(harness ? { harness } : {}) })
          .map((w) => ({
            id: w.id,
            topic: w.topic,
            harness: w.harness,
            executorId: w.executorId,
            instanceId: w.instanceId,
            state: w.state,
            managed: w.managed,
            lastSeenAt: w.lastSeenAt,
            leaseUntil: w.leaseUntil,
            failureCount: w.failureCount,
            lastError: w.lastError,
            disabledAt: w.disabledAt,
            createdAt: w.createdAt,
            updatedAt: w.updatedAt,
          }));

        const byKey = new Map();
        const entry = (h, agentId) => {
          const key = `${h}\0${agentId}`;
          let row = byKey.get(key);
          if (!row) {
            row = {
              harness: h,
              agentId,
              lastSeenAt: null,
              lastModel: null,
              sessions: 0,
              assigned: 0,
              claimed: 0,
            };
            byKey.set(key, row);
          }
          return row;
        };
        const keep = (h) => !harness || h === harness;

        const sessions = store.db.prepare(`
          SELECT harness, agent_id, COUNT(*) AS sessions, MAX(created_at) AS last_at
            FROM work_sessions
           WHERE deleted_at IS NULL AND kind != 'system'
           GROUP BY harness, agent_id
        `).all();
        for (const r of sessions) {
          if (!keep(r.harness)) continue;
          const row = entry(r.harness, r.agent_id);
          row.sessions = r.sessions;
          if (r.last_at != null && (row.lastSeenAt == null || r.last_at > row.lastSeenAt)) row.lastSeenAt = r.last_at;
        }

        const seen = store.db.prepare(`
          SELECT harness, agent_id, MAX(created_at) AS last_at
            FROM usage_events
           WHERE harness != 'system' AND agent_id != 'system'
           GROUP BY harness, agent_id
        `).all();
        for (const r of seen) {
          if (!keep(r.harness)) continue;
          const row = entry(r.harness, r.agent_id);
          if (r.last_at != null && (row.lastSeenAt == null || r.last_at > row.lastSeenAt)) row.lastSeenAt = r.last_at;
        }

        const models = store.db.prepare(`
          SELECT harness, agent_id, model FROM (
            SELECT harness, agent_id, model,
                   ROW_NUMBER() OVER (PARTITION BY harness, agent_id ORDER BY created_at DESC, id DESC) AS rn
              FROM usage_events
             WHERE model IS NOT NULL
          ) WHERE rn = 1
        `).all();
        for (const r of models) {
          if (!keep(r.harness)) continue;
          entry(r.harness, r.agent_id).lastModel = r.model ?? null;
        }

        const assigned = store.db.prepare(`
          SELECT s.assignee_harness AS harness, s.assignee_agent AS agent_id,
                 COUNT(*) AS assigned,
                 SUM(CASE WHEN s.status = 'in_progress' THEN 1 ELSE 0 END) AS claimed
            FROM item_state s
           WHERE s.deleted_at IS NULL
             AND s.status NOT IN ('done', 'cancelled')
             AND s.assignee_harness IS NOT NULL
             AND s.assignee_agent IS NOT NULL
           GROUP BY s.assignee_harness, s.assignee_agent
        `).all();
        for (const r of assigned) {
          if (!keep(r.harness)) continue;
          const row = entry(r.harness, r.agent_id);
          row.assigned = r.assigned;
          row.claimed = r.claimed;
        }

        const agents = [...byKey.values()].sort(
          (a, b) => a.harness.localeCompare(b.harness) || a.agentId.localeCompare(b.agentId),
        );
        const summary = { executors: executors.length, agents: agents.length };
        return ok(JSON.stringify({ executors, agents, summary }), {
          status: "ok",
          agentId: identity.agent,
          ...(harness ? { harness } : {}),
          executors: executors.length,
          agents: agents.length,
        });
      } catch (e) {
        logger?.warn?.(`backlog_fleet failed: ${e?.message}`);
        return err(`backlog_fleet failed: ${e?.message}`, "error");
      }
    },
  };
}
