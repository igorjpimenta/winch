import { parseArgs } from "node:util";
import { defaultPermissionsPath, loadPermissionsForCli } from "../permissions/index.js";
import { createRuntimeToolSurface } from "../tools/tool-surface.js";
import { fail, makeLogger } from "./runtime.js";

export async function runProfile({ rest, openStore }) {
  const [group, sub, ...subRest] = rest;
  if (group !== "token") {
    fail(`unknown command: profile ${group ?? ""}`.trim());
  }
  if (!["add", "list", "revoke"].includes(sub)) {
    fail("usage: winch profile token (add --profile NAME [--name LABEL]|list|revoke <id>)");
  }
  if (sub === "add") {
    let values;
    try {
      ({ values } = parseArgs({
        args: subRest,
        options: {
          profile: { type: "string", multiple: true },
          name: { type: "string" },
        },
        allowPositionals: false,
      }));
    } catch (e) {
      fail(`winch: ${e.message}`);
    }
    const profiles = values.profile ?? [];
    if (profiles.length > 1) {
      fail("winch profile token add accepts exactly one --profile (repeat is an error)");
    }
    if (profiles.length !== 1 || !String(profiles[0]).trim()) {
      fail("winch profile token add requires exactly one --profile NAME");
    }
    const profile = String(profiles[0]).trim();
    const logger = makeLogger();
    const store = openStore();
    try {
      let snapshot;
      try {
        snapshot = loadPermissionsForCli({
          filePath: defaultPermissionsPath(),
          logger,
          surface: createRuntimeToolSurface({ capabilities: store.capability?.modules }),
        });
      } catch (e) {
        fail(String(e?.message ?? e), 1);
      }
      if (!snapshot.profiles.has(profile)) {
        fail(
          `winch: unknown profile: ${profile} (known: ${snapshot.profileNames.join(", ") || "(none)"})`,
          1,
        );
      }
      const created = store.mcpToken.add({ name: values.name ?? "", profile });
      console.log(JSON.stringify(created, null, 2));
    } catch (e) {
      fail(`winch: ${e?.message ?? e}`, 1);
    } finally {
      store.close();
    }
    return;
  }
  if (sub === "list") {
    const store = openStore();
    try {
      console.log(JSON.stringify(store.mcpToken.list(), null, 2));
    } finally {
      store.close();
    }
    return;
  }
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: subRest,
      options: { id: { type: "string" } },
      allowPositionals: true,
    }));
  } catch (e) {
    fail(`winch: ${e.message}`);
  }
  const id = positionals[0] ?? values.id;
  if (!id) fail("usage: winch profile token revoke <id>");
  const store = openStore();
  try {
    const revoked = store.mcpToken.revoke(id);
    if (!revoked) fail(`winch: no active profile token: ${id}`, 1);
    console.log(JSON.stringify(revoked, null, 2));
  } finally {
    store.close();
  }
}
