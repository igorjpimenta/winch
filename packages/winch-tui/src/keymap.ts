export type KeyLayer = "root" | "detail" | "modal" | "input";

export interface KeyDefinition {
  id: string;
  layer: KeyLayer;
  keys: string[];
  display: string;
  label: string;
  description: string;
  group: string;
  informational?: boolean;
  hint?: boolean;
}

const ARROW_DISPLAY: Record<string, string> = {
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
};

const NAME_ALIASES: Record<string, string> = {
  return: "enter",
  enter: "enter",
  escape: "esc",
  esc: "esc",
  space: "space",
  pageup: "pageup",
  "page up": "pageup",
  pgup: "pageup",
  pagedown: "pagedown",
  "page down": "pagedown",
  pgdn: "pagedown",
  backspace: "backspace",
  delete: "delete",
  tab: "tab",
  home: "home",
  end: "end",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
};

const MOD_ORDER = ["ctrl", "alt", "shift"];

function formatCanonical(mods: string[], base: string) {
  const ordered = MOD_ORDER.filter((m) => mods.includes(m));
  return ordered.length ? `${ordered.join("+")}+${base}` : base;
}

export function normalizeKey(event: any): string {
  if (typeof event === "string") {
    const raw = event.trim();
    if (!raw) return "";
    if (raw.length === 1) {
      if (/[A-Z]/.test(raw)) return `shift+${raw.toLowerCase()}`;
      if (raw === " ") return "space";
      return raw;
    }
    const parts = raw.split("+").filter(Boolean);
    const keyPart = parts.pop() ?? "";
    let mods: string[] = [];
    for (const p of parts) {
      const low = p.toLowerCase();
      if (low === "ctrl" || low === "control") mods.push("ctrl");
      else if (low === "alt" || low === "option" || low === "opt" || low === "meta") mods.push("alt");
      else if (low === "shift") mods.push("shift");
    }
    let base = NAME_ALIASES[keyPart.toLowerCase()] ?? keyPart;
    if (base.length === 1 && /[A-Z]/.test(base) && mods.length === 0) {
      base = base.toLowerCase();
      if (!mods.includes("shift")) mods.push("shift");
    } else if (base.length === 1) {
      base = base.toLowerCase();
    }
    if (base === " ") base = "space";
    return formatCanonical(mods, base);
  }
  if (!event) return "";
  const name = String(event.name ?? event.key ?? "");
  const ctrl = Boolean(event.ctrl);
  const alt = Boolean(event.meta || event.option || event.alt);
  let shift = Boolean(event.shift);
  if (!name) return "";
  let base = name;
  if (base.length === 1) {
    if (/[A-Z]/.test(base)) {
      base = base.toLowerCase();
      shift = true;
    } else if (/[a-z]/.test(base)) {
      base = base.toLowerCase();
    } else if (base === " ") {
      base = "space";
    }
  } else {
    base = NAME_ALIASES[base.toLowerCase()] ?? base.toLowerCase();
  }
  const mods: string[] = [];
  if (ctrl) mods.push("ctrl");
  if (alt) mods.push("alt");
  if (shift && (/^[a-z]$/.test(base) || base === "tab" || base === "enter" || ["up", "down", "left", "right", "pageup", "pagedown", "home", "end"].includes(base))) mods.push("shift");
  return formatCanonical(mods, base);
}

export function isPrintableKey(event: any, normalized?: string) {
  const key = normalized ?? normalizeKey(event);
  if (!key) return false;
  const parts = key.split("+");
  const base = parts[parts.length - 1];
  if (parts.length === 1 && base.length === 1) return true;
  if (key === "space") return true;
  return false;
}

export function isEditableInputKey(event: any, normalized?: string) {
  const key = normalized ?? normalizeKey(event);
  if (isPrintableKey(event, key)) return true;
  const base = key.split("+").pop();
  if (["backspace", "delete"].includes(base ?? "")) return true;
  if (["left", "right", "home", "end"].includes(base ?? "") && !key.startsWith("alt+") && !key.startsWith("ctrl+")) return true;
  if (key.startsWith("ctrl+") && ["a", "e", "u", "w", "k"].includes(key.slice(5))) return true;
  return false;
}

export const KEY_DEFINITIONS: KeyDefinition[] = [
  { id: "app.palette", layer: "root", keys: ["ctrl+p"], display: "Ctrl+P", label: "palette", description: "Open the command palette", group: "Global", hint: true },
  { id: "app.help", layer: "root", keys: ["?"], display: "?", label: "help", description: "Open keyboard help grouped by layer", group: "Global", hint: true },
  { id: "app.quit", layer: "root", keys: ["q"], display: "q", label: "quit", description: "Quit from the root console", group: "Global" },
  { id: "app.cancel", layer: "root", keys: ["ctrl+c"], display: "Ctrl+C", label: "cancel / quit", description: "Cancel the active dialog or input; quit only from root", group: "Global" },
  { id: "app.retry", layer: "root", keys: ["ctrl+r"], display: "Ctrl+R", label: "retry", description: "Retry failed snapshot fetches / reconnect stream", group: "Global" },

  { id: "view.queues", layer: "root", keys: ["1"], display: "1", label: "Queues", description: "Jump to Queues", group: "Navigation" },
  { id: "view.backlog", layer: "root", keys: ["2"], display: "2", label: "Backlog", description: "Jump to Backlog", group: "Navigation" },
  { id: "view.dispatch", layer: "root", keys: ["3"], display: "3", label: "Dispatch", description: "Jump to Dispatch", group: "Navigation" },
  { id: "view.activity", layer: "root", keys: ["4"], display: "4", label: "Activity", description: "Jump to Activity", group: "Navigation" },
  { id: "view.events", layer: "root", keys: ["5"], display: "5", label: "Events", description: "Jump to Events", group: "Navigation" },
  { id: "history.back", layer: "root", keys: ["alt+left"], display: "Alt+←", label: "history", description: "Back in jump history", group: "Navigation", hint: true },
  { id: "history.forward", layer: "root", keys: ["alt+right"], display: "Alt+→", label: "forward", description: "Forward in jump history", group: "Navigation", hint: true },
  { id: "subtabs.prev", layer: "root", keys: ["["], display: "[ ]", label: "sub-tab", description: "Previous sub-tab", group: "Navigation", hint: true },
  { id: "subtabs.next", layer: "root", keys: ["]"], display: "[ ]", label: "sub-tab", description: "Next sub-tab", group: "Navigation" },
  { id: "list.move", layer: "root", keys: ["up", "down", "k", "j"], display: "j/k", label: "move", description: "Move selection up/down", group: "Navigation", hint: true },
  { id: "list.pageUp", layer: "root", keys: ["pageup"], display: "PgUp", label: "page up", description: "Page up", group: "Navigation" },
  { id: "list.pageDown", layer: "root", keys: ["pagedown"], display: "PgDn", label: "page down", description: "Page down", group: "Navigation" },
  { id: "list.top", layer: "root", keys: ["home"], display: "Home", label: "top", description: "Jump to first row", group: "Navigation" },
  { id: "list.bottom", layer: "root", keys: ["end"], display: "End", label: "bottom", description: "Jump to last row", group: "Navigation" },
  { id: "focus.detail", layer: "root", keys: ["tab"], display: "Tab", label: "detail", description: "Toggle detail focus", group: "Navigation", hint: true },
  { id: "open.detail", layer: "root", keys: ["enter"], display: "Enter", label: "detail", description: "Open selected row detail", group: "Navigation" },
  { id: "filter.open", layer: "root", keys: ["/"], display: "/", label: "filter", description: "Filter the current list", group: "Navigation", hint: true },
  { id: "filter.clear", layer: "root", keys: ["x"], display: "x", label: "clear", description: "Clear the current filter", group: "Navigation", hint: true },
  { id: "filter.status", layer: "root", keys: ["s"], display: "s", label: "status", description: "Cycle status filter", group: "Navigation", hint: true },

  { id: "queue.resolve", layer: "root", keys: ["r"], display: "r", label: "resolve", description: "Resolve the selected HITL child", group: "Queues", hint: true },
  { id: "queue.resume", layer: "root", keys: ["g"], display: "g", label: "resume", description: "Resume a blocked gate", group: "Queues", hint: true },
  { id: "queue.assign", layer: "root", keys: ["a"], display: "a", label: "assign", description: "Assign or unassign the selected task", group: "Queues", hint: true },
  { id: "queue.merge", layer: "root", keys: ["m"], display: "m", label: "merge", description: "Run merge-detect for a repo path", group: "Queues", hint: true },
  { id: "queue.release", layer: "root", keys: ["shift+r"], display: "R", label: "release", description: "Release an epic from a repo path", group: "Queues", hint: true },

  { id: "backlog.toggleFold", layer: "root", keys: ["h", "left", "l", "right"], display: "h/l", label: "fold", description: "Fold or expand the selected tree node", group: "Backlog", hint: true },
  { id: "backlog.epic", layer: "root", keys: ["e"], display: "e", label: "epic", description: "Pick an epic filter", group: "Backlog", hint: true },
  { id: "backlog.terminal", layer: "root", keys: ["t"], display: "t", label: "terminal", description: "Toggle terminal items", group: "Backlog", hint: true },

  { id: "dispatch.test", layer: "root", keys: ["w"], display: "w", label: "test", description: "Test the selected webhook endpoint", group: "Dispatch", hint: true },
  { id: "dispatch.revoke", layer: "root", keys: ["shift+w"], display: "W", label: "revoke", description: "Revoke the selected webhook endpoint", group: "Dispatch", hint: true },

  { id: "events.pause", layer: "root", keys: ["p"], display: "p", label: "pause", description: "Pause or resume event ingestion", group: "Events", hint: true },
  { id: "events.follow", layer: "root", keys: ["f"], display: "f", label: "follow", description: "Re-enable follow-tail scrolling", group: "Events", hint: true },

  { id: "detail.move", layer: "detail", keys: ["up", "down", "j", "k", "pageup", "pagedown", "home", "end"], display: "j/k", label: "scroll", description: "Scroll the focused detail pane", group: "Detail" },
  { id: "detail.back", layer: "detail", keys: ["esc"], display: "Esc", label: "list", description: "Return focus to the list", group: "Detail" },

  { id: "modal.escape", layer: "modal", keys: ["esc"], display: "Esc", label: "close", description: "Close the top dialog or cancel the active input", group: "Dialog" },
  { id: "modal.cancel", layer: "modal", keys: ["ctrl+c"], display: "Ctrl+C", label: "cancel", description: "Cancel the active dialog or input", group: "Dialog" },
  { id: "modal.submit", layer: "modal", keys: ["enter"], display: "Enter", label: "run", description: "Run the selected dialog action or submit the form", group: "Dialog" },
  { id: "modal.up", layer: "modal", keys: ["up"], display: "↑", label: "up", description: "Move dialog selection up", group: "Dialog" },
  { id: "modal.down", layer: "modal", keys: ["down"], display: "↓", label: "down", description: "Move dialog selection down", group: "Dialog" },
  { id: "modal.left", layer: "modal", keys: ["left"], display: "←", label: "left", description: "Move dialog choice left", group: "Dialog" },
  { id: "modal.right", layer: "modal", keys: ["right"], display: "→", label: "right", description: "Move dialog choice right", group: "Dialog" },
  { id: "modal.tab", layer: "modal", keys: ["tab"], display: "Tab", label: "next", description: "Next dialog field or choice", group: "Dialog" },
  { id: "modal.shiftTab", layer: "modal", keys: ["shift+tab"], display: "Shift+Tab", label: "prev", description: "Previous dialog field or choice", group: "Dialog" },
  { id: "modal.pageUp", layer: "modal", keys: ["pageup"], display: "PgUp", label: "page up", description: "Dialog body page up", group: "Dialog" },
  { id: "modal.pageDown", layer: "modal", keys: ["pagedown"], display: "PgDn", label: "page down", description: "Dialog body page down", group: "Dialog" },
  { id: "modal.home", layer: "modal", keys: ["home"], display: "Home", label: "top", description: "Dialog body top", group: "Dialog" },
  { id: "modal.end", layer: "modal", keys: ["end"], display: "End", label: "bottom", description: "Dialog body bottom", group: "Dialog" },

  { id: "input.type", layer: "input", keys: [], display: "type", label: "edit text", description: "Type to edit the focused field; shortcuts do not fire while typing", group: "Input", informational: true },
  { id: "input.cursor", layer: "input", keys: [], display: "←/→", label: "cursor", description: "Move the text cursor", group: "Input", informational: true },
  { id: "input.field", layer: "input", keys: [], display: "Tab", label: "next field", description: "Move between form fields", group: "Input", informational: true },
  { id: "input.submit", layer: "input", keys: [], display: "Enter", label: "submit", description: "Submit the active form", group: "Input", informational: true },
  { id: "input.cancel", layer: "input", keys: [], display: "Esc", label: "cancel", description: "Cancel the active input or dialog", group: "Input", informational: true },
];

export function createKeymapRegistry(definitions: KeyDefinition[] = KEY_DEFINITIONS) {
  const byId = new Map<string, KeyDefinition>();
  const byKey = new Map<string, Map<string, KeyDefinition>>();
  for (const def of definitions) {
    byId.set(def.id, def);
    let layerMap = byKey.get(def.layer);
    if (!layerMap) {
      layerMap = new Map();
      byKey.set(def.layer, layerMap);
    }
    for (const rawKey of def.keys) {
      const key = normalizeKey(rawKey);
      if (!key) continue;
      if (!layerMap.has(key)) layerMap.set(key, def);
    }
  }
  const layers: KeyLayer[] = ["root", "detail", "modal", "input"];

  function find(layer: KeyLayer, rawKey: any) {
    const key = normalizeKey(rawKey);
    if (!key) return null;
    const def = byKey.get(layer)?.get(key) ?? null;
    return def ? { def, key } : null;
  }

  function resolve(rawKey: any, opts: { layers?: KeyLayer[] } = {}) {
    const active = (opts.layers ?? ["root"]).filter((l) => layers.includes(l));
    const key = normalizeKey(rawKey);
    if (!key) return null;
    const has = (layer: KeyLayer) => active.includes(layer);
    if (has("input")) {
      const modal = has("modal") ? find("modal", key) : null;
      if (isEditableInputKey(rawKey, key)) return null;
      if (modal) return { id: modal.def.id, def: modal.def, key };
      if (has("modal")) return null;
      // Input without a modal still owns its typed input.
      return null;
    }
    if (has("modal")) {
      const hit = find("modal", key);
      if (!hit) return null;
      return { id: hit.def.id, def: hit.def, key };
    }
    if (has("detail")) {
      const hit = find("detail", key);
      if (hit) return { id: hit.def.id, def: hit.def, key };
    }
    if (has("root")) {
      const hit = find("root", key);
      if (!hit) return null;
      return { id: hit.def.id, def: hit.def, key };
    }
    return null;
  }

  function get(id: string) {
    return byId.get(id) ?? null;
  }

  function keyOf(id: string) {
    return byId.get(id)?.display ?? "";
  }

  function helpSections() {
    return layers.map((layer) => ({
      layer,
      title: layer === "root" ? "Root / views" : layer === "detail" ? "Detail pane" : layer === "modal" ? "Dialogs & modals" : "Text inputs",
      entries: definitions.filter((d) => d.layer === layer),
    }));
  }

  function footerHints(ids: string[], opts: { disabled?: (id: string) => string | null } = {}) {
    return ids.map((id) => {
      const def = byId.get(id);
      if (!def) return null;
      const reason = opts.disabled?.(id) ?? null;
      return { id, key: def.display, label: def.label, desc: def.description, disabled: Boolean(reason), reason };
    }).filter(Boolean) as Array<{ id: string; key: string; label: string; desc: string; disabled: boolean; reason: string | null }>;
  }

  return { definitions, layers, resolve, get, keyOf, helpSections, footerHints, normalizeKey };
}

export type KeymapRegistry = ReturnType<typeof createKeymapRegistry>;

export const keymap = createKeymapRegistry();

export function keyDisplay(rawKey: string) {
  const key = normalizeKey(rawKey);
  if (ARROW_DISPLAY[key]) return ARROW_DISPLAY[key];
  return rawKey;
}
