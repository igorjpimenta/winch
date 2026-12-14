import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bearerFromHeader,
  effectiveGrant,
  grantAllowsTool,
  grantAllowsVerb,
  grantFromEntry,
  lookupBearer,
  parseBearerConfig,
} from "../../../../src/capabilities/grants.js";

test("legacy WINCH_BEARER is one operator token", () => {
  const cfg = parseBearerConfig({ env: { WINCH_BEARER: "tok" } });
  const entry = lookupBearer(cfg, "tok");
  assert.equal(entry.profile, "operator");
  assert.equal(entry.tenant, null);
  assert.equal(lookupBearer(cfg, "nope"), null);
});

test("WINCH_BEARERS maps tokens to profiles, tenants and per-agent narrowing", () => {
  const cfg = parseBearerConfig({
    env: {
      WINCH_BEARERS: JSON.stringify({
        "tok-p": "planner",
        "tok-w": { profile: "worker", tenant: "acme", agents: { "worker-1": "planner" } },
        "tok-o": { profile: "operator" },
      }),
      WINCH_AGENT_PROFILES: JSON.stringify({ "worker-2": "reviewer", "planner-1": "operator" }),
    },
  });
  assert.equal(cfg.tokens.size, 3);
  const worker = lookupBearer(cfg, "tok-w");
  assert.equal(worker.tenant, "acme");
  assert.equal(cfg.agentProfiles.get("worker-2"), "reviewer");

  const wGrant = grantFromEntry(worker);
  assert.equal(grantAllowsTool(wGrant, "backlog_capability_bind"), true);
  assert.equal(grantAllowsTool(wGrant, "backlog_capability_admin"), false);

  const narrowedByEntry = effectiveGrant(wGrant, worker, "worker-1", cfg.agentProfiles);
  assert.deepEqual(narrowedByEntry.classes, { read: "*" });
  const narrowedByEnv = effectiveGrant(wGrant, worker, "worker-2", cfg.agentProfiles);
  assert.deepEqual(narrowedByEnv.classes, { read: "*" });
  // A planner bearer cannot be widened by an operator agent profile.
  const pEntry = lookupBearer(cfg, "tok-p");
  const notWidened = effectiveGrant(grantFromEntry(pEntry), pEntry, "planner-1", cfg.agentProfiles);
  assert.deepEqual(notWidened.classes, { read: "*" });
  assert.equal(grantAllowsTool(notWidened, "backlog_capability_bind"), false);
});

test("profile grants cover capability tools only, backlog tools stay visible", () => {
  const planner = grantFromEntry(lookupBearer(parseBearerConfig({ env: { WINCH_BEARERS: JSON.stringify({ p: "planner" }) } }), "p"));
  assert.equal(grantAllowsTool(planner, "backlog_claim"), true);
  assert.equal(grantAllowsTool(planner, "backlog_capability_read"), true);
  assert.equal(grantAllowsTool(planner, "backlog_capability_describe"), true);
  assert.equal(grantAllowsTool(planner, "backlog_capability_bind"), false);
  assert.equal(grantAllowsTool(planner, "backlog_capability_prepare"), false);
  assert.equal(grantAllowsTool(planner, "backlog_capability_admin"), false);
  assert.equal(grantAllowsVerb(planner, "read"), true);
  assert.equal(grantAllowsVerb(planner, "bind"), false);

  const worker = grantFromEntry({ profile: "worker", tenant: null });
  assert.equal(grantAllowsVerb(worker, "bind"), true);
  assert.equal(grantAllowsVerb(worker, "prepare"), true);
  assert.equal(grantAllowsVerb(worker, "admin"), false);
});

test("bad bearer configs refuse startup instead of falling open", () => {
  assert.throws(() => parseBearerConfig({ env: {} }), /WINCH_BEARER/);
  assert.throws(() => parseBearerConfig({ env: { WINCH_BEARERS: "{" } }), /not valid JSON/);
  assert.throws(() => parseBearerConfig({ env: { WINCH_BEARERS: JSON.stringify({ t: "root" }) } }), /unknown profile/);
  assert.throws(
    () => parseBearerConfig({ env: { WINCH_BEARERS: JSON.stringify({ t: { profile: "worker", tenant: "" } }) } }),
    /tenant must be a non-empty string/,
  );
  assert.throws(
    () => parseBearerConfig({ env: { WINCH_BEARER: "t", WINCH_AGENT_PROFILES: JSON.stringify({ a: "root" }) } }),
    /unknown profile/,
  );
});

test("bearerFromHeader requires the Bearer scheme", () => {
  assert.equal(bearerFromHeader("Bearer abc"), "abc");
  assert.equal(bearerFromHeader("bearer  abc  "), "abc");
  assert.equal(bearerFromHeader("Basic abc"), null);
  assert.equal(bearerFromHeader(undefined), null);
});
