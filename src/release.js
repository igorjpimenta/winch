// release.js — render release notes from the store, then open a branch + PR
// that carries the backlog markers the merge detector keys on (`Backlog:
// <item-id>`, optional `Backlog-Task: <task-id>`, optional `Release: vX.Y.Z`).

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

async function defaultAsyncExec(cmd, args, opts = {}) {
  const { stdout } = await execFileP(cmd, args, { encoding: "utf8", ...opts });
  return stdout;
}

export function renderReleaseNotes(store, epicId) {
  const epic = store.epic.get(epicId);
  if (!epic) throw new Error(`epic not found: ${epicId}`);
  const stories = store.item.list({ kind: "story", parentId: epicId });
  const lines = [
    `# Release notes — ${epic.title}`,
    "",
    `Epic: ${epic.id} · status: ${epic.status} · priority: ${epic.priority}`,
    epic.acceptance ? `\n## Acceptance\n${epic.acceptance}` : "",
    "",
    "## Stories",
  ];
  for (const s of stories) {
    lines.push(`- [${s.status}] ${s.id} ${s.title}${s.acceptance ? ` — ${s.acceptance}` : ""}`);
    for (const t of store.item.tree(s.id).filter((r) => r.kind === "task")) {
      const mark = t.status === "done" ? "x" : " ";
      lines.push(`  - [${mark}] ${t.id} ${t.title}${t.result_summary ? ` — ${t.result_summary.split("\n")[0]}` : ""}`);
    }
  }
  const gated = store.item
    .list({ kind: "task", status: "blocked" })
    .filter((t) => t.epic_id === epicId && t.gate_type);
  if (gated.length) {
    lines.push("", "## Open gates");
    for (const g of gated) lines.push(`- ${g.gate_type}: ${g.id} ${g.title}`);
  }
  const ids = store.item.tree(epicId).map((r) => r.id);
  const count = ids.length
    ? store.db.prepare(`SELECT COUNT(*) AS n FROM item_events WHERE item_id IN (${ids.map(() => "?").join(",")})`).get(...ids).n
    : 0;
  lines.push("", `## Audit`, `- ${count} recorded events across this epic's tasks`, "");
  return lines.filter((l) => l !== null && l !== undefined).join("\n");
}

/**
 * Open a release PR in `cwd` (a git checkout with gh auth). Returns
 * {prUrl, branch, notes}. `exec` is injectable for tests; the default runs
 * git/gh synchronously and throws on non-zero exit.
 */
export function shipRelease(store, { epicId, taskId = null, version = null, base = "main", cwd = process.cwd(), exec = execFileSync } = {}) {
  const epic = store.epic.get(epicId);
  if (!epic) throw new Error(`epic not found: ${epicId}`);
  const slug = epicId.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const branch = `release/${slug}`;
  const notes = renderReleaseNotes(store, epicId);
  const marker = [`Backlog: ${epicId}`];
  if (taskId) marker.push(`Backlog-Task: ${taskId}`);
  if (version) marker.push(`Release: ${version}`);
  const notesPath = `RELEASE-NOTES-${epicId}.md`;

  const sh = (cmd, args) => exec(cmd, args, { cwd, encoding: "utf8" });
  try { sh("git", ["checkout", base]); } catch { /* fresh branch from current HEAD */ }
  sh("git", ["checkout", "-B", branch]);
  sh("bash", ["-c", `cat > ${notesPath} <<'RELEASE_NOTES_EOF'\n${notes}\nRELEASE_NOTES_EOF`]);
  sh("git", ["add", notesPath]);
  sh("git", ["commit", "-m", `docs(release): ${epic.title}`]);
  sh("git", ["push", "-u", "origin", branch, "--force-with-lease"]);
  const body = [
    notes,
    "",
    "---",
    marker.join(" · "),
    "_Opened by winch release automation; merge closes the loop with the merge detector._",
  ].join("\n");
  const prUrl = sh("gh", [
    "pr", "create", "--base", base, "--head", branch,
    "--title", `docs(release): ${epic.title}`,
    "--body", body,
  ]).trim();
  return { prUrl, branch, notes, notesPath };
}

export async function shipReleaseAsync(store, { epicId, taskId = null, version = null, base = "main", cwd = process.cwd(), exec = defaultAsyncExec } = {}) {
  const epic = store.epic.get(epicId);
  if (!epic) throw new Error(`epic not found: ${epicId}`);
  const slug = epicId.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const branch = `release/${slug}`;
  const notes = renderReleaseNotes(store, epicId);
  const marker = [`Backlog: ${epicId}`];
  if (taskId) marker.push(`Backlog-Task: ${taskId}`);
  if (version) marker.push(`Release: ${version}`);
  const notesPath = `RELEASE-NOTES-${epicId}.md`;

  const sh = async (cmd, args) => exec(cmd, args, { cwd, encoding: "utf8" });
  try { await sh("git", ["checkout", base]); } catch { /* fresh branch from current HEAD */ }
  await sh("git", ["checkout", "-B", branch]);
  await sh("bash", ["-c", `cat > ${notesPath} <<'RELEASE_NOTES_EOF'\n${notes}\nRELEASE_NOTES_EOF`]);
  await sh("git", ["add", notesPath]);
  await sh("git", ["commit", "-m", `docs(release): ${epic.title}`]);
  await sh("git", ["push", "-u", "origin", branch, "--force-with-lease"]);
  const body = [
    notes,
    "",
    "---",
    marker.join(" · "),
    "_Opened by winch release automation; merge closes the loop with the merge detector._",
  ].join("\n");
  const prUrl = (await sh("gh", [
    "pr", "create", "--base", base, "--head", branch,
    "--title", `docs(release): ${epic.title}`,
    "--body", body,
  ])).trim();
  return { prUrl, branch, notes, notesPath };
}

const invokedDirectly = process.argv[1]?.endsWith("release.js");
if (invokedDirectly) {
  const { createStore } = await import("./store/index.js");
  const argv = process.argv.slice(2);
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
  const epicId = get("--epic");
  if (!epicId) { console.error("usage: release.js --epic <id> [--task <id>] [--version vX.Y.Z] [--base main]"); process.exit(2); }
  const store = createStore();
  try {
    const r = shipRelease(store, { epicId, taskId: get("--task"), version: get("--version"), base: get("--base") || "main" });
    console.log(r.prUrl);
  } catch (e) {
    console.error(`release failed: ${e.message ?? e}`);
    process.exitCode = 1;
  } finally {
    store.close();
  }
}
