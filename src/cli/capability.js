import { parseArgs } from "node:util";
import { CAPABILITIES } from "../capabilities/index.js";
import { fail, loadConfig } from "./runtime.js";

// The CLI row view: store state plus the declarative meta of the capability.
function capabilityView(store, r) {
  const meta = (store.capability.modules?.[r.name] ?? CAPABILITIES[r.name])?.meta ?? {};
  return {
    name: r.name,
    enabled: r.enabled,
    known: r.known,
    appliesTo: meta.kinds ?? [],
    summary: meta.summary ?? null,
    satisfiedBy: meta.satisfiedBy ?? null,
    config: r.config,
    updated_at: r.updated_at,
    engines: r.engines ?? [],
  };
}

function runCapabilityList(openStore) {
  const store = openStore();
  try {
    console.log(JSON.stringify(store.capability.list().map((r) => capabilityView(store, r)), null, 2));
  } finally {
    store.close();
  }
}

function runCapabilityProvision({ name, values, openStore }) {
  if (!values.item) fail("usage: winch capability provision <name> --item ID");
  const store = openStore();
  let layer;
  try {
    layer = store.capability.provision(name, values.item);
  } catch (e) {
    store.close();
    fail(`winch: ${e.message}`);
  }
  store.close();
  console.log(JSON.stringify(layer, null, 2));
}

const CAPABILITY_SET_OPTIONS = {
  enabled: { type: "boolean" },
  disabled: { type: "boolean" },
  config: { type: "string" },
  item: { type: "string" },
};

export async function runCapability({ rest, openStore }) {
  const [sub, ...tail] = rest;
  const capability = CAPABILITIES[sub];
  if (capability?.cli) return capability.cli({ rest: tail, openStore });
  const [name, ...subRest] = tail;
  if (sub === "list") {
    runCapabilityList(openStore);
    return;
  }
  if (!["set", "provision"].includes(sub)) fail("usage: winch capability (list|set|provision) …");
  if (!name) fail(`usage: winch capability ${sub} <name> …`);
  if (!CAPABILITIES[name]) fail(`unknown capability: ${name} (known: ${Object.keys(CAPABILITIES).join(", ")})`);
  const { values } = parseArgs({ args: subRest, options: CAPABILITY_SET_OPTIONS });
  if (sub === "provision") {
    runCapabilityProvision({ name, values, openStore });
    return;
  }
  runCapabilitySet({ name, values, openStore });
}

function runCapabilitySet({ name, values, openStore }) {
  if (values.enabled && values.disabled) fail("winch: choose one of --enabled or --disabled");
  const config = values.config === undefined ? undefined : loadConfig(values);
  if (config !== undefined && (config === null || typeof config !== "object" || Array.isArray(config))) {
    fail("winch: --config must be a JSON object");
  }
  const enabled = values.enabled ? true : values.disabled ? false : undefined;
  if (enabled === undefined && config === undefined) {
    fail("winch: capability set needs --enabled, --disabled or --config");
  }
  const store = openStore();
  let row;
  try {
    row = store.capability.set(name, { enabled, config });
  } catch (e) {
    store.close();
    fail(`winch: ${e.message}`);
  }
  const out = capabilityView(store, row);
  store.close();
  console.log(JSON.stringify(out, null, 2));
}
