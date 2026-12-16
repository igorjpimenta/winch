import { parseArgs } from "node:util";
import { runDoctor } from "../plugins/doctor.js";
import { fail } from "./runtime.js";

export async function runDoctorCommand({ rest }) {
  let fix = false;
  try {
    const { values } = parseArgs({
      args: rest,
      options: { fix: { type: "boolean" } },
      allowPositionals: false,
    });
    fix = Boolean(values.fix);
  } catch {
    fail("usage: winch doctor [--fix]");
  }
  const result = await runDoctor({ fix });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

export async function runPluginsCommand({ rest, plan, logger, openStore }) {
  const [namespace, ...pluginArgs] = rest;
  if (!namespace) fail("usage: winch plugins <namespace> <subcommand> …");
  const handler = plan.commands?.get(namespace);
  if (!handler) {
    const loaded = plan.plugins.map((p) => p.name);
    fail(
      `winch: unknown plugin command namespace ${JSON.stringify(namespace)}` +
      (loaded.length ? ` (loaded: ${loaded.join(", ")})` : " (no plugins loaded)")
    );
  }
  let code;
  try {
    code = await handler(pluginArgs, {
      env: process.env,
      logger,
      openStore: (config) => openStore(config),
      stdout: process.stdout,
      stderr: process.stderr,
    });
  } catch (err) {
    console.error(`winch: plugins ${namespace} failed: ${err?.message ?? err}`);
    process.exitCode = 1;
    return;
  }
  if (typeof code === "number" && code !== 0) process.exitCode = code;
}
