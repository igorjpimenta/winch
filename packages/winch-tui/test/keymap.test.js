import { test } from "node:test";
import assert from "node:assert/strict";
import { keymap, normalizeKey, isPrintableKey, isEditableInputKey, KEY_DEFINITIONS } from "../src/keymap.ts";

test("normalizeKey canonicalizes arrows, modifiers, enter/esc aliases and capitals", () => {
  assert.equal(normalizeKey("Enter"), "enter");
  assert.equal(normalizeKey("Escape"), "esc");
  assert.equal(normalizeKey("Ctrl+P"), "ctrl+p");
  assert.equal(normalizeKey("Alt+Left"), "alt+left");
  assert.equal(normalizeKey("shift+w"), "shift+w");
  assert.equal(normalizeKey("A"), "shift+a");
  assert.equal(normalizeKey({ name: "left", meta: true }), "alt+left");
  assert.equal(normalizeKey({ name: "w", shift: true }), "shift+w");
  assert.equal(normalizeKey({ name: " ", ctrl: false }), "space");
  assert.equal(normalizeKey(""), "");
  assert.equal(isPrintableKey("a"), true);
  assert.equal(isPrintableKey("ctrl+a"), false);
  assert.equal(isEditableInputKey("backspace"), true);
  assert.equal(isEditableInputKey("left"), true);
  assert.equal(isEditableInputKey("ctrl+a"), true);
  assert.equal(isEditableInputKey("ctrl+p"), false);
  assert.equal(isEditableInputKey("up"), false);
});

test("layered keymap isolates typing from shortcuts and routes modal controls", () => {
  // Root layer view keys
  assert.equal(keymap.resolve("1", { layers: ["root"] }).id, "view.queues");
  assert.equal(keymap.resolve("j", { layers: ["root"] }).id, "list.move");
  assert.equal(keymap.resolve("q", { layers: ["root"] }).id, "app.quit");
  // Input + modal: printable keys go to input, never shortcuts
  assert.equal(keymap.resolve("q", { layers: ["input", "modal"] }), null);
  assert.equal(keymap.resolve("1", { layers: ["input", "modal"] }), null);
  assert.equal(keymap.resolve("ctrl+p", { layers: ["input", "modal"] }), null);
  // Modal controls still resolve while input active
  assert.equal(keymap.resolve("escape", { layers: ["input", "modal"] }).id, "modal.escape");
  assert.equal(keymap.resolve("ctrl+c", { layers: ["input", "modal"] }).id, "modal.cancel");
  assert.equal(keymap.resolve("tab", { layers: ["input", "modal"] }).id, "modal.tab");
  assert.equal(keymap.resolve("enter", { layers: ["input", "modal"] }).id, "modal.submit");
  assert.equal(keymap.resolve("up", { layers: ["input", "modal"] }).id, "modal.up");
  // Modal layer blocks root shortcuts
  assert.equal(keymap.resolve("q", { layers: ["modal"] }), null);
  assert.equal(keymap.resolve("1", { layers: ["modal"] }), null);
  assert.equal(keymap.resolve("escape", { layers: ["modal"] }).id, "modal.escape");
  // Detail layer owns esc/scroll, root remains reachable when not claimed
  assert.equal(keymap.resolve("escape", { layers: ["detail", "root"] }).id, "detail.back");
  assert.equal(keymap.resolve("j", { layers: ["detail", "root"] }).id, "detail.move");
  assert.equal(keymap.resolve("ctrl+p", { layers: ["detail", "root"] }).id, "app.palette");
  assert.equal(keymap.resolve("unknown", { layers: ["root"] }), null);
});

test("helpSections includes all four layers with registry entries and footerHints respects disabled", () => {
  const sections = keymap.helpSections();
  assert.deepEqual(sections.map((s) => s.layer), ["root", "detail", "modal", "input"]);
  for (const sec of sections) assert.ok(sec.entries.length > 0);
  assert.ok(KEY_DEFINITIONS.some((d) => d.id === "queue.resolve" && d.keys.includes("r")));
  const hints = keymap.footerHints(["queue.resolve", "filter.open", "missing"], { disabled: (id) => (id === "queue.resolve" ? "unavailable" : null) });
  assert.equal(hints.length, 2);
  assert.equal(hints[0].disabled, true);
  assert.equal(hints[0].reason, "unavailable");
  assert.equal(hints[1].disabled, false);
  assert.equal(keymap.keyOf("app.palette"), "Ctrl+P");
});
