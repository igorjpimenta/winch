import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../src/store/index.js";

// Generated from the schema the migrations produce, never from a hand-kept
// model: open a throwaway store, read it back with PRAGMAs, write the page.
// Run with `node scripts/er-diagram.mjs`.
function readSchema() {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-er-"));
  const store = createStore({ dbPath: path.join(dir, "schema.sqlite") });
  try {
    const db = store.db;
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name",
    ).all().map((row) => row.name);
    const out = {};
    for (const t of tables) {
      const cols = db.prepare(`PRAGMA table_info(${t})`).all()
        .map((c) => ({ name: c.name, type: c.type, pk: c.pk, nn: c.notnull, dflt: c.dflt_value }));
      const fks = db.prepare(`PRAGMA foreign_key_list(${t})`).all()
        .map((f) => ({ from: f.from, table: f.table, to: f.to, on: f.on_delete }));
      const idx = db.prepare(`PRAGMA index_list(${t})`).all().map((i) => ({
        name: i.name,
        unique: !!i.unique,
        partial: !!i.partial,
        origin: i.origin,
        cols: db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name),
      }));
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(t).sql;
      const checks = [...sql.matchAll(/CONSTRAINT "([a-z_]+)" CHECK/g)].map((m) => m[1]);
      out[t] = { cols, fks, idx, checks };
    }
    const totalIdx = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='index' AND sql IS NOT NULL").get().n;
    return { tables: out, totalIdx };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const PAGE_DIR = path.join(import.meta.dirname, "er-diagram");
const MIGRATIONS = path.join(import.meta.dirname, "..", ".migrations");
const MIGRATION_HEAD = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort().at(-1)?.replace(/\.sql$/, "") ?? "unknown";
const TODAY = new Date().toISOString().slice(0, 10);
const OUT = path.join(import.meta.dirname, "..", "docs", "schema.html");

const S = readSchema();
const T = S.tables;
const names = Object.keys(T).sort();

const DOMAINS = {
  tree: { label: "Backlog tree", color: "#58a6ff", tables: ["items", "item_state", "item_tags", "item_capabilities", "item_edges", "item_events"] },
  exec: { label: "Execution", color: "#3fb950", tables: ["work_sessions", "attempts", "artifacts", "usage_events"] },
  cap: { label: "Capabilities", color: "#bc8cff", tables: ["capabilities", "workspaces", "repo_checkouts", "repos"] },
  dispatch: { label: "Dispatch", color: "#d29922", tables: ["admission_queue", "admission_attempts", "dispatch_events", "resume_deliveries"] },
  hook: { label: "Webhooks", color: "#39c5cf", tables: ["webhooks", "webhook_deliveries", "webhook_delivery_attempts"] },
};
const domainOf = {};
for (const [k, d] of Object.entries(DOMAINS)) {
  // A branch carries only the migrations it has: the domain list is the reading
  // of the whole schema, so name the tables that exist here, not all of them.
  d.tables = d.tables.filter((t) => t in T);
  for (const t of d.tables) domainOf[t] = k;
}
const unassigned = names.filter((t) => !domainOf[t]);
if (unassigned.length) throw new Error(`er-diagram: no domain for ${unassigned.join(", ")}`);
const domainIndex = Object.fromEntries(Object.keys(DOMAINS).map((k, i) => [k, i]));

// Longest path over FK edges, ignoring the self-reference.
const layer = {};
const memo = (t, stack = new Set()) => {
  if (layer[t] !== undefined) return layer[t];
  if (stack.has(t)) return 0;
  stack.add(t);
  const parents = T[t].fks.map((f) => f.table).filter((p) => p !== t);
  layer[t] = parents.length ? Math.max(...parents.map((p) => memo(p, stack) + 1)) : 0;
  stack.delete(t);
  return layer[t];
};
for (const t of names) memo(t);

const byLayer = [];
for (const t of names) (byLayer[layer[t]] ??= []).push(t);
for (const arr of byLayer) arr.sort((a, b) => (domainIndex[domainOf[a]] - domainIndex[domainOf[b]]) || a.localeCompare(b));

// Barycenter: pull each table toward the average row of its parents.
const rowIndex = {};
byLayer.forEach((arr) => arr.forEach((t, i) => { rowIndex[t] = i; }));
for (let pass = 0; pass < 3; pass++) {
  for (let L = 1; L < byLayer.length; L++) {
    const score = (t) => {
      const ps = T[t].fks.map((f) => f.table).filter((p) => p !== t && rowIndex[p] !== undefined && layer[p] < L);
      return ps.length ? ps.reduce((n, p) => n + rowIndex[p], 0) / ps.length : rowIndex[t];
    };
    byLayer[L].sort((a, b) => score(a) - score(b));
    byLayer[L].forEach((t, i) => { rowIndex[t] = i; });
  }
}

// Every column is drawn inside its table, so a box is as tall as its schema and
// a layer stacks by accumulated height instead of a fixed pitch.
const W = 232, HEAD = 42, ROWH = 13.2, PADB = 8, COLX = [14, 288, 562, 836], TOP = 74, PGAP = 18;
const nodeH = (t) => HEAD + T[t].cols.length * ROWH + PADB;
const pos = {};
byLayer.forEach((arr, L) => {
  let y = TOP;
  for (const t of arr) {
    const h = nodeH(t);
    pos[t] = { x: COLX[L], y, h, cx: COLX[L] + W / 2, cy: y + h / 2 };
    y += h + PGAP;
  }
});
const svgH = Math.max(...Object.values(pos).map((p) => p.y + p.h)) + 26;
const svgW = COLX[3] + W + 16;

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const edges = [];
for (const t of names) {
  for (const fk of T[t].fks) {
    const p = fk.table;
    if (p === t) {
      const b = pos[t];
      edges.push(`<path class="edge self" data-from="${t}" data-to="${t}" data-fk="${t}.${fk.from}" data-pk="${t}.${fk.to}" d="M ${b.cx - 14} ${b.y} C ${b.cx - 14} ${b.y - 26}, ${b.cx + 14} ${b.y - 26}, ${b.cx + 14} ${b.y}" marker-end="url(#ar)"><title>${esc(t)}.${esc(fk.from)} → ${esc(t)}.${esc(fk.to)} (self)</title></path>`);
      continue;
    }
    const a = pos[t], b = pos[p];
    const back = layer[p] < layer[t];
    let d, from, to;
    if (back) {
      d = `M ${a.x} ${a.cy} C ${a.x - 55} ${a.cy}, ${b.x + W + 55} ${b.cy}, ${b.x + W} ${b.cy}`;
      from = t; to = p;
    } else {
      d = `M ${a.x + W} ${a.cy} C ${a.x + W + 55} ${a.cy}, ${b.x - 55} ${b.cy}, ${b.x} ${b.cy}`;
      from = t; to = p;
    }
    edges.push(`<path class="edge d-${domainOf[t]}${back ? " back" : ""}" data-from="${from}" data-to="${to}" data-fk="${t}.${fk.from}" data-pk="${p}.${fk.to}" d="${d}" marker-end="url(#ar)"><title>${esc(t)}.${esc(fk.from)} → ${esc(p)}.${esc(fk.to)}${back ? " (back-reference)" : ""}</title></path>`);
  }
}

const fkCol = {};
for (const t of names) for (const fk of T[t].fks) fkCol[t + "." + fk.from] = fk.table;

const nodes = names.map((t) => {
  const b = pos[t];
  const d = DOMAINS[domainOf[t]];
  const col = d.color;
  const rows = T[t].cols.map((c, i) => {
    const y = b.y + HEAD + 9.6 + i * ROWH;
    const type = String(c.type).toLowerCase().replace("integer", "int");
    const arrow = fkCol[t + "." + c.name] ? `<tspan class="gfx">→ </tspan>` : "";
    return `<text x="${b.x + 12}" y="${y}" class="gcn${c.pk ? " pk" : ""}" data-k="${t}.${c.name}">${arrow}${esc(c.name)}</text>` +
      `<text x="${b.x + W - 12}" y="${y}" class="gct">${esc(type)}${c.nn ? "" : `<tspan class="gnul">?</tspan>`}</text>`;
  }).join("");
  return `<g class="node" data-id="${t}">
    <rect x="${b.x}" y="${b.y}" width="${W}" height="${b.h}" rx="7" fill="#161b22" stroke="#30363d"/>
    <rect x="${b.x}" y="${b.y}" width="4" height="${b.h}" rx="2" fill="${col}"/>
    <text x="${b.x + 14}" y="${b.y + 18}" class="tn">${esc(t)}</text>
    <text x="${b.x + 14}" y="${b.y + 31}" class="ts">${T[t].fks.length} fk${T[t].fks.length === 1 ? "" : "s"}</text>
    <line x1="${b.x + 1}" y1="${b.y + HEAD - 5}" x2="${b.x + W - 1}" y2="${b.y + HEAD - 5}" stroke="#21262d"/>
    ${rows}
  </g>`;
}).join("\n");

const legend = Object.entries(DOMAINS).map(([k, d]) =>
  `<button type="button" class="lg" data-domain="${k}"><i class="dot" style="background:${d.color}"></i>${d.label}</button>`).join("");

const fkList = names.filter((t) => T[t].fks.length).map((t) => `
  <div class="fkgroup"><div class="fkhead">${esc(t)}</div>${T[t].fks.map((f) => `<div class="fkrow"><code>${esc(f.from)}</code><span class="arrow">→</span><code>${esc(f.table)}.${esc(f.to)}</code>${f.on !== "no action" ? `<span class="fkdel">${esc(f.on)}</span>` : ""}</div>`).join("")}</div>`).join("");

// ---- detail cards -------------------------------------------------------
const fkByCol = {};
for (const t of names) for (const fk of T[t].fks) (fkByCol[t] ??= {})[fk.from] = `${fk.table}.${fk.to}${fk.on === "cascade" ? " · cascade" : fk.on === "restrict" ? " · restrict" : ""}`;
const uniqueByCol = {};
for (const t of names) for (const i of T[t].idx) {
  // A text primary key creates an automatic unique index; the pk badge already
  // says so, and `uq` must mean a deliberate constraint.
  if (i.origin !== "c") continue;
  if (i.unique && i.cols.length === 1 && i.cols[0]) uniqueByCol[t + "." + i.cols[0]] = true;
}

function card(t) {
  const rows = T[t].cols.map((c) => {
    const badges = [];
    if (c.pk) badges.push(`<span class="b b-pk">pk</span>`);
    if (fkByCol[t]?.[c.name]) badges.push(`<span class="b b-fk">${esc(fkByCol[t][c.name])}</span>`);
    if (uniqueByCol[t + "." + c.name]) badges.push(`<span class="b b-uq">uq</span>`);
    const dflt = c.dflt == null ? "" : ` <span class="dft">${esc(String(c.dflt).replace(/'/g, ""))}</span>`;
    return `<tr><td class="cn">${esc(c.name)}${c.pk > 1 ? ` <span class="b b-pk">pk${c.pk}</span>` : ""}</td><td class="ct">${esc(c.type.toLowerCase())}${c.nn ? "" : "<span class=\"nul\">?</span>"}${dflt}</td><td class="cb">${badges.join(" ")}</td></tr>`;
  }).join("");
  const checks = T[t].checks.length
    ? `<div class="checks">checks: ${T[t].checks.map((c) => `<code>${esc(c)}</code>`).join(" ")}</div>` : "";
  return `<div class="tcard">
    <div class="thead"><span class="tname">${esc(t)}</span><span class="tcount">${T[t].cols.length} cols</span></div>
    <table class="cols"><tbody>${rows}</tbody></table>${checks}
  </div>`;
}

const domainSections = Object.entries(DOMAINS).map(([k, d], i) => `
  <h3><span class="swatch" style="background:${d.color}"></span>${d.label} <span class="muted">· ${d.tables.length} tables</span></h3>
  <div class="tgrid">${d.tables.map(card).join("")}</div>`).join("");

const uniqueCount = names.reduce((n, t) => n + T[t].idx.filter((i) => i.unique && i.origin === "c").length, 0);
const partialCount = names.reduce((n, t) => n + T[t].idx.filter((i) => i.partial).length, 0);

const stats = [
  [String(names.length), "tables", "one tree, one ledger"],
  [String(names.reduce((n, t) => n + T[t].fks.length, 0)), "foreign keys", "including 1 self-reference"],
  [String(S.totalIdx), "indexes", `${uniqueCount} unique · ${partialCount} partial`],
  [String(Object.keys(DOMAINS).length), "domains", "tree · execution · capabilities · dispatch · hooks"],
  ["2", "capability layers", "workspaces, repo_checkouts"],
];

// ---- the repo pair, by journey -----------------------------------------
const JSTEPS = [
  { v: "repo remote add", a: "w", b: "", note: "before any task exists" },
  { v: "repo bind", a: "rw", b: "w", note: "no network" },
  { v: "repo checkout", a: "rw", b: "rw", note: "clone, fetch, worktree add" },
  { v: "wake · repo show", a: "r", b: "r", note: "where the code is" },
  { v: "close sweep · prune", a: "d*", b: "d", note: "the one asymmetry" },
];
const JX = JSTEPS.map((_, i) => 224 + i * 186);
const laneY = [112, 216];
const dot = (kind, x, y) => {
  if (kind === "w") return `<circle cx="${x}" cy="${y}" r="6" fill="#3fb950"/>`;
  if (kind === "r") return `<circle cx="${x}" cy="${y}" r="5.6" fill="none" stroke="#58a6ff" stroke-width="1.8"/>`;
  if (kind === "rw") return `<circle cx="${x - 8}" cy="${y}" r="5" fill="none" stroke="#58a6ff" stroke-width="1.6"/><circle cx="${x + 8}" cy="${y}" r="6" fill="#3fb950"/>`;
  if (kind === "d") return `<rect x="${x - 5.6}" y="${y - 5.6}" width="11.2" height="11.2" transform="rotate(45 ${x} ${y})" fill="#f85149"/>`;
  if (kind === "d*") return `<rect x="${x - 5.6}" y="${y - 5.6}" width="11.2" height="11.2" transform="rotate(45 ${x} ${y})" fill="#f85149" opacity=".35"/>`;
  return "";
};
const journeySvg = `<svg viewBox="0 0 1090 300" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Which repo table each journey verb reads, writes or deletes">
  <defs><marker id="ja" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#4a5560"/></marker></defs>
  ${JSTEPS.map((s, i) => `<text x="${JX[i]}" y="26" class="jstep">${esc(s.v)}</text><text x="${JX[i]}" y="42" class="jnote">${esc(s.note)}</text>`).join("")}
  <line x1="196" y1="${laneY[0]}" x2="1050" y2="${laneY[0]}" stroke="#30363d" stroke-width="1.2" marker-end="url(#ja)"/>
  <line x1="196" y1="${laneY[1]}" x2="1050" y2="${laneY[1]}" stroke="#30363d" stroke-width="1.2" marker-end="url(#ja)"/>
  <text x="16" y="106" class="jname">repos</text><text x="16" y="121" class="jrole">shared clone</text><text x="16" y="134" class="jrole2">one per repository · outlives tasks</text>
  <text x="16" y="210" class="jname">repo_checkouts</text><text x="16" y="225" class="jrole">one worktree</text><text x="16" y="238" class="jrole2">one per workspace · dies with it</text>
  ${JSTEPS.map((s, i) => dot(s.a, JX[i], laneY[0]) + dot(s.b, JX[i], laneY[1])).join("")}
</svg>`;

// ---- adoption: same in-place rewrite, three triggers --------------------
const FLOWS = [
  {
    tag: "1 · on checkout — shipped",
    steps: [
      ["repo checkout", "operator, already network", "op"],
      ["read the source origin", "git -C &lt;path&gt; remote get-url", "read"],
      ["rewrite repos.id", "url, state, cascaded", "write"],
      ["git remote set-url", "clone keeps its objects", "write"],
    ],
  },
  {
    tag: "2 · on read — a write where a read was",
    steps: [
      ["wake · repo show", "called on every session", "op"],
      ["read the source origin", "a git subprocess per read", "read"],
      ["rewrite repos.id", "a write inside a read", "bad"],
      ["git fetch", "read is now a network call", "bad"],
    ],
  },
  {
    tag: "3 · on demand — detect first, adopt on purpose",
    steps: [
      ["repo list", "read only", "read"],
      ["adoptable: github.com/…", "nothing changes yet", "read"],
      ["repo adopt", "operator says yes", "op"],
      ["rewrite repos.id", "same cascade", "write"],
    ],
  },
];
const FX = [184, 375, 566, 757], FCW = 166, FCH = 46, LANE = [132, 214, 296];
const fcolor = { op: "#30363d", read: "#58a6ff", write: "#3fb950", bad: "#f85149" };
const fchip = (s, i, cy) => {
  const x = FX[i], y = cy - FCH / 2;
  return `<g><rect x="${x}" y="${y}" width="${FCW}" height="${FCH}" rx="7" fill="#12171d" stroke="${fcolor[s[2]]}" stroke-width="${s[2] === "bad" ? 1.6 : 1.1}"/>` +
    `<text x="${x + 11}" y="${y + 18}" class="ftitle">${s[0]}</text>` +
    `<text x="${x + 11}" y="${y + 33}" class="fnote">${s[1]}</text></g>`;
};
const flowsSvg = `<svg viewBox="0 0 1090 356" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Three triggers that adopt a path remote into the network remote its source now points at">
  <defs><marker id="fa" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#4a5560"/></marker></defs>
  <rect x="8" y="92" width="152" height="248" rx="9" fill="#12171d" stroke="#30363d"/>
  <text x="20" y="114" class="jname">path-bound</text>
  <text x="20" y="132" class="jrole2">repos.id</text><text x="20" y="145" class="jmono">/Users/me/proj</text>
  <text x="20" y="167" class="jrole2">clone</text><text x="20" y="180" class="jmono">…/proj.git</text>
  <text x="20" y="202" class="jrole2">worktree</text><text x="20" y="215" class="jmono">&lt;ws&gt;/repos/proj</text>
  <text x="20" y="237" class="jrole2">meanwhile</text><text x="20" y="250" class="jmono">source gains</text><text x="20" y="263" class="jmono">an origin</text>
  <text x="20" y="285" class="jmono" fill="#58a6ff">github.com/…</text>
  <rect x="941" y="92" width="141" height="248" rx="9" fill="#12171d" stroke="#3fb950"/>
  <text x="953" y="114" class="jname">adopted</text>
  <text x="953" y="136" class="jrole2">same clone</text><text x="953" y="149" class="jmono">same worktree</text>
  <text x="953" y="171" class="jrole2">branch kept</text><text x="953" y="184" class="jmono">winch/&lt;item&gt;</text>
  <text x="953" y="206" class="jrole2">no rebind</text><text x="953" y="219" class="jmono">no re-clone</text>
  <text x="953" y="241" class="jrole2">nothing lost</text>
  ${FLOWS.map((f, li) => {
    const cy = LANE[li];
    return `<text x="184" y="${cy - 34}" class="fcap">${f.tag}</text>` +
      f.steps.map((s, i) => fchip(s, i, cy)).join("") +
      f.steps.slice(1).map((_, i) => `<path class="fedge" d="M ${FX[i] + FCW + 2} ${cy} L ${FX[i + 1] - 3} ${cy}" marker-end="url(#fa)"/>`).join("") +
      `<path class="fedge" d="M 162 ${cy} L ${FX[0] - 3} ${cy}" marker-end="url(#fa)"/>` +
      `<path class="fedge" d="M ${FX[3] + FCW + 2} ${cy} L 939 ${cy}" marker-end="url(#fa)"/>`;
  }).join("")}
</svg>`;

const cards = stats.map(([n, l, c]) => `<div class="card"><div class="n">${n}</div><div class="lbl">${l}</div><div class="ctx">${c}</div></div>`).join("\n  ");

// ---- markdown ------------------------------------------------------------
// GitHub strips <style> and <script>, so the page cannot be embedded as it is.
// The readable form is what GitHub renders natively: Mermaid flowcharts for the
// graph, then plain tables for everything a diagram cannot carry — types,
// defaults, on-delete rules.

const fkTarget = (t, c) => T[t].fks.find((f) => f.from === c);

// One box per table, one arrow per foreign key, the column as the label. All
// attributes here would be 2260 px wide and unreadable once GitHub scales it.
function graphMermaid() {
  const edges = [];
  for (const t of names) {
    for (const fk of T[t].fks) edges.push(`  ${t} -->|${fk.from}| ${fk.table}`);
  }
  return ["```mermaid", "flowchart LR", ...edges, "```"].join("\n");
}

// Key columns only, inside the box: the attributes that carry structure. Every
// other column is in the table below, and drawing all of them made the domain
// diagrams 1900-2400 px wide — GitHub scales that to the page and the labels
// stop being readable.
function keyLabel(t) {
  const lines = [`${t}<br/>`];
  for (const c of T[t].cols) {
    const keys = [];
    if (c.pk) keys.push(c.pk > 1 ? `pk${c.pk}` : "pk");
    const fk = fkTarget(t, c.name);
    if (fk) keys.push(`fk → ${fk.table}.${fk.to}`);
    if (uniqueByCol[t + "." + c.name]) keys.push("uq");
    if (keys.length) lines.push(`${c.name} ${keys.join(", ")}<br/>`);
  }
  const label = lines.join("");
  return label.endsWith("<br/>") ? label.slice(0, -5) : label;
}

function domainMermaid(d) {
  const inside = new Set(d.tables);
  const nodes = d.tables.map((t) => `  ${t}["${keyLabel(t)}"]`);
  const edges = [];
  for (const t of d.tables) {
    for (const fk of T[t].fks) if (inside.has(fk.table)) edges.push(`  ${t} -->|${fk.from}| ${fk.table}`);
  }
  return ["```mermaid", "flowchart TD", ...nodes, ...edges, "```"].join("\n");
}

const cell = (v) => String(v ?? "").replace(/\|/g, "\\|");

function columnTable(t) {
  const rows = T[t].cols.map((c) => {
    const fk = fkTarget(t, c.name);
    const key = c.pk
      ? (c.pk > 1 ? `pk ${c.pk}` : "pk")
      : fk
        ? `fk → ${fk.table}.${fk.to}`
        : uniqueByCol[t + "." + c.name] ? "uq" : "—";
    const dflt = c.dflt == null ? "" : String(c.dflt).replace(/'/g, "");
    return `| \`${c.name}\` | ${cell(String(c.type).toLowerCase())} | ${c.nn ? "no" : "yes"} | ${dflt ? `\`${cell(dflt)}\`` : ""} | ${key} |`;
  });
  return [`| column | type | null | default | key |`, `|---|---|---|---|---|`, ...rows].join("\n");
}

function domainMarkdown() {
  return Object.entries(DOMAINS).map(([, d]) => {
    const blocks = d.tables.map((t) => `#### \`${t}\`\n\n${columnTable(t)}`);
    return `### ${d.label}\n\n${domainMermaid(d)}\n\n${blocks.join("\n\n")}`;
  }).join("\n\n");
}

function foreignKeyTable() {
  const rows = [];
  for (const t of names) {
    for (const fk of T[t].fks) {
      rows.push(`| \`${t}.${fk.from}\` | \`${fk.table}.${fk.to}\` | ${cell(fk.on)} |`);
    }
  }
  return ["| column | references | on delete |", "|---|---|---|", ...rows].join("\n");
}

function checksMarkdown() {
  const rows = names.filter((t) => T[t].checks.length)
    .map((t) => `| \`${t}\` | ${T[t].checks.map((c) => `\`${c}\``).join(", ")} |`);
  return ["| table | checks |", "|---|---|", ...rows].join("\n");
}

// The trips a transaction makes through this schema, which no FK arrow shows.
const JOURNEY_TABLE = `| verb | \`repos\` | \`repo_checkouts\` | network |
|---|---|---|---|
| \`repo remote add\` | write | — | no |
| \`repo bind\` | write if new | write | no |
| \`repo checkout\` | read, write on fetch | read, write | yes |
| \`repo show\` · wake | read | read | no |
| close sweep | — | delete | no |
| \`repo prune\` | delete, when unreferenced | — | no |`;

const ADOPTION_TABLE = `| trigger | writes inside | verdict |
|---|---|---|
| on \`checkout\` | an operator verb that already touches the network | **shipped** — zero new commands, and the rewrite happens only when the source really learned a remote |
| on a read (\`show\`, wake) | a write where the code promises none, plus a git subprocess per wake | rejected — \`ensure()\` and \`drain()\` both say a read never provisions |
| on demand (\`repo adopt\`) | an explicit command | rejected — the row would say \`adoptable\` until someone runs it, and \`origin\`/\`upstream\` is a fork question |

The rewrite is in place: the row's key, its url and the clone's \`origin\` move
together while every worktree stays where it is, which is why an unpushed
\`winch/*\` branch survives it. \`repos.git_dir\` is the stored truth instead of
being recomputed from the key, and \`repo_checkouts.repo_id\` cascades on update,
so the key can move under the worktree. A refusal — more than one source
remote, no \`origin\`, an identity that already has a row — leaves the row
exactly as it was.`;

// The repo pair belongs to one capability: a branch that has not brought the
// migration in has neither table, and neither narrative.
function repoSection() {
  if (!T.repos || !T.repo_checkouts) return "";
  return `## The repo pair, by journey

Two tables serve one capability: one row is the repository, the other is its
assignment to a task's directory — and the verbs are what tells them apart.

${JOURNEY_TABLE}

The asymmetry is the design: a task's worktree disappears when the task closes,
but the clone it came from survives every task and is deleted only on purpose.
The foreign key says the same thing — \`repo_checkouts.workspace_id\` cascades,
\`repo_checkouts.repo_id\` restricts.

## Adopting a path that learned a remote

A repository bound by absolute path is the same repository once its source gains
a network remote. The three possible triggers differ in *who* is allowed to
write:

${ADOPTION_TABLE}

`;
}

function renderMarkdown() {
  const fkCount = names.reduce((n, t) => n + T[t].fks.length, 0);
  return `# winch — the schema

Generated from the schema the migrations produce, never from a hand-kept model:
a temporary store opens (applying every migration) and the diagram is read back
with \`PRAGMA table_info\`, \`PRAGMA foreign_key_list\`, \`PRAGMA index_list\` and
the \`sqlite_master\` SQL text.

**${names.length} tables · ${fkCount} foreign keys · ${S.totalIdx} indexes
(${uniqueCount} unique, ${partialCount} partial) · ${Object.keys(DOMAINS).length} domains.**
The interactive version — click a table to pin its keys, filter by domain —
is [the Pages build](https://igorjpimenta.github.io/winch/schema.html). Both it
and this page are written by \`node scripts/er-diagram.mjs\`.

Everything hangs off \`items\`. Delivery hangs off \`admission_queue\`; a worktree
hangs off the workspace directory that holds it; webhooks hang off a
subscription. No table stores a capability twice.

## The graph

${graphMermaid()}

Mermaid draws what GitHub can render: every table and every foreign key, the
arrow leaving the row that holds the column and pointing at the row it names.
Each domain below repeats the graph around its own tables, listing only the key
columns inside each box — the full column list is in the tables underneath.

${repoSection()}## The tables

Every column, in the order SQLite holds it.

${domainMarkdown()}

## Foreign keys

${foreignKeyTable()}

## Check constraints

${checksMarkdown()}

The rules carried by those checks, which a column listing cannot state:

- An epic has no parent; every story and task has one — the tree is one table,
  not three.
- A \`ready\` row must name both a harness and an agent.
- \`human\` only ever pairs with the reserved \`human_in_the_loop\` harness.
- At most one open attempt per item, and one open admission per item and
  harness — retries update, they do not duplicate.
- A re-planned child replaces rather than duplicates.
- One directory per item, one item per directory; one worktree per workspace,
  one path per worktree.
- A clone cannot vanish under a worktree (\`restrict\`), but an adopted identity
  moves under it (\`cascade\` on update).
- Usage is idempotent per harness, agent, session and turn.

## Method

Layer assignment is the longest path over the foreign-key graph; row order
within a layer is a barycenter pass to shorten edges. Not shown: row counts (the
database is empty), and the generated columns \`wait_kind\` /
\`current_child_key\` are drawn as ordinary columns.

Not enforced by the database: the capability registry's \`requires\` chain and the
"declared capability must be satisfied before ready" rule — both live in code,
on top of these rows.

---

\`${MIGRATION_HEAD}\` head · generated ${TODAY}
`;
}

// `page.html` holds the prose and the markup; this script only computes what
// goes in the holes. Values with `${` in them must never be re-interpreted,
// which is why the replacement is a function, not a string.
function fill(template, vars) {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (whole, key) => (key in vars ? vars[key] : whole));
}

const read = (file) => readFileSync(path.join(PAGE_DIR, file), "utf8").trimEnd();
const html = fill(read("page.html"), {
  CSS: read("page.css"),
  JS: read("page.js"),
  DATA: JSON.stringify({
    domainOf: Object.fromEntries(names.map((t) => [t, domainOf[t]])),
    colorOf: Object.fromEntries(Object.entries(DOMAINS).map(([k, d]) => [k, d.color])),
  }),
  COUNT: String(names.length),
  TODAY,
  MIGRATION_HEAD,
  SVG_W: String(svgW),
  SVG_H: String(svgH),
  EDGES: edges.join("\n"),
  NODES: nodes,
  LEGEND: legend,
  FK_LIST: fkList,
  JOURNEY_SVG: journeySvg,
  FLOWS_SVG: flowsSvg,
  CARDS: cards,
  DOMAIN_SECTIONS: domainSections,
});

writeFileSync(OUT, html);
// Pages serves `/docs` as a site root, so the folder needs an entry file. A
// redirect keeps `schema.html` as the descriptive name in the repo.
const DOCS = path.join(import.meta.dirname, "..", "docs");
writeFileSync(path.join(DOCS, "index.html"),
  `<!doctype html>\n<meta charset="utf-8">\n<title>winch — the schema</title>\n` +
  `<meta http-equiv="refresh" content="0; url=schema.html">\n` +
  `<a href="schema.html">winch — the schema</a>\n`);
const MD_OUT = path.join(import.meta.dirname, "..", "docs", "schema.md");
const markdown = renderMarkdown();
writeFileSync(MD_OUT, markdown);
console.log(`wrote docs/schema.html (${names.length} tables, ${html.length} bytes)`);
console.log(`wrote docs/schema.md (${names.length} tables, ${markdown.length} bytes)`);
