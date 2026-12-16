import { parseArgs } from "node:util";
import { defaultProfilesPath, loadProfilesForCli } from "../profiles/index.js";
import { fail, makeLogger } from "./runtime.js";

export async function runMcp({ rest, openStore }) {
  const [group, sub, ...subRest] = rest;
  if (group !== "token") {
    fail(`unknown command: mcp ${group ?? ""}`.trim());
  }
  if (!["add", "list", "revoke"].includes(sub)) {
    fail("usage: winch mcp token (add --profile NAME [--name LABEL]|list|revoke <id>)");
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
      fail("winch mcp token add accepts exactly one --profile (repeat is an error)");
    }
    if (profiles.length !== 1 || !String(profiles[0]).trim()) {
      fail("winch mcp token add requires exactly one --profile NAME");
    }
    const profile = String(profiles[0]).trim();
    const logger = makeLogger();
    let snapshot;
    try {
      snapshot = loadProfilesForCli({ filePath: defaultProfilesPath(), logger });
    } catch (e) {
      fail(String(e?.message ?? e), 1);
    }
    if (!snapshot.profiles.has(profile)) {
      fail(
        `winch: unknown profile: ${profile} (known: ${snapshot.profileNames.join(", ") || "(none)"})`,
        1,
      );
    }
    const store = openStore();
    try {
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
  if (!id) fail("usage: winch mcp token revoke <id>");
  const store = openStore();
  try {
    const revoked = store.mcpToken.revoke(id);
    if (!revoked) fail(`winch: no active profile token: ${id}`, 1);
    console.log(JSON.stringify(revoked, null, 2));
  } finally {
    store.close();
  }
}
