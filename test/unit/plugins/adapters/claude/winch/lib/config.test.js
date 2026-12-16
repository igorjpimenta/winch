// config.test.js — config precedence and sidecar env/auth overlays.
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_DISPATCH_URL,
  DEFAULT_HARNESS,
  dispatchAuthHeaders,
  resolvePluginConfig,
  sidecarEnvOverlay,
} from "../../../../../../../plugins/adapters/claude/winch/lib/config.js";

test("config precedence: env overrides plugin userConfig overrides defaults", () => {
  const envCfg = resolvePluginConfig({
    options: { harness: "opt", consumer_id: "opt-c", executor_id: "opt-e", dispatch_url: "http://opt/", sidecar_port: 111 },
    env: {
      WINCH_HARNESS: "env",
      WINCH_CONSUMER_ID: "env-c",
      WINCH_EXECUTOR_ID: "env-e",
      WINCH_DISPATCH_URL: "http://env///",
      WINCH_CLAUDE_SIDECAR_PORT: "222",
    },
    hostname: "host",
  });
  assert.deepEqual(envCfg, {
    harness: "env",
    consumerId: "env-c",
    executorId: "env-e",
    dispatchUrl: "http://env",
    sidecarPort: 222,
    dispatchEnabled: true,
  });

  const defaults = resolvePluginConfig({ hostname: "host" });
  assert.equal(defaults.harness, DEFAULT_HARNESS);
  assert.equal(defaults.consumerId, "claude:host");
  assert.equal(defaults.dispatchUrl, DEFAULT_DISPATCH_URL);
  assert.equal(defaults.sidecarPort, 0);

  const optCfg = resolvePluginConfig({ options: { harness: "opt", consumerId: "opt-c" }, hostname: "host" });
  assert.equal(optCfg.harness, "opt");
  assert.equal(optCfg.consumerId, "opt-c");

  const disabled = resolvePluginConfig({ env: { WINCH_DISPATCH_ENABLED: "0" }, options: { executor_id: "e" } });
  assert.equal(disabled.dispatchEnabled, false);
  const disabledOpt = resolvePluginConfig({ options: { dispatchEnabled: false } });
  assert.equal(disabledOpt.dispatchEnabled, false);
});

test("sidecar env overlay carries config, bearer, token and binary overrides", () => {
  const cfg = resolvePluginConfig({ env: { WINCH_EXECUTOR_ID: "e1" }, hostname: "host" });
  const overlay = sidecarEnvOverlay(cfg, {
    WINCH_WEBHOOK_BEARER: "bearer",
    WINCH_DISPATCH_TOKEN: "mgmt",
    WINCH_CLAUDE_STATE_DIR: "/state",
    WINCH_CLAUDE_BIN: "/claude",
    WINCH_BIN: "/winch",
  });
  assert.equal(overlay.WINCH_HARNESS, "claude");
  assert.equal(overlay.WINCH_CONSUMER_ID, "claude:host");
  assert.equal(overlay.WINCH_EXECUTOR_ID, "e1");
  assert.equal(overlay.WINCH_CLAUDE_SIDECAR_PORT, "0");
  assert.equal(overlay.WINCH_WEBHOOK_BEARER, "bearer");
  assert.equal(overlay.WINCH_DISPATCH_TOKEN, "mgmt");
  assert.equal(overlay.WINCH_CLAUDE_STATE_DIR, "/state");
  assert.equal(overlay.WINCH_CLAUDE_BIN, "/claude");
  assert.equal(overlay.WINCH_BIN, "/winch");
  assert.deepEqual(dispatchAuthHeaders(""), { "content-type": "application/json" });
  assert.deepEqual(dispatchAuthHeaders("tok"), { "content-type": "application/json", authorization: "Bearer tok" });
});

