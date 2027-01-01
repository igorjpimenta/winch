// shared.test.js — the helpers every handler depends on, tested directly:
// note clamping and the store-only handoff text.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createStore } from "../../../../src/store/index.js";
import { clampNote, renderReceiverPrompt } from "../../../../src/tools/shared.js";

let dir, store;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "winch-shared-"));
  store = createStore({ dbPath: path.join(dir, "store.sqlite") });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function seed() {
  const epic = store.epic.create({ title: "Epic", acceptance: "EP-AC", status: "in_progress" });
  const story = store.story.create({ epicId: epic.id, title: "Story", acceptance: "STORY-AC", status: "in_progress" });
  const task = store.task.create({ storyId: story.id, title: "Task", status: "ready", executionKind: "manual", assigned: "atlas", assigneeHarness: "test" });
  return { epic, story, task };
}

test("clampNote keeps short notes and truncates long ones", () => {
  assert.equal(clampNote("short", 10), "short");
  const long = "x".repeat(30);
  const got = clampNote(long, 10);
  assert.equal(got.length, 11);
  assert.ok(got.endsWith("…"));
  assert.equal(clampNote(undefined), null);
  assert.equal(clampNote(42), null);
  assert.equal(clampNote("y".repeat(2500)).length, 2001);
});

test("renderReceiverPrompt is a projection of the store and nothing else", () => {
  const { epic, story, task } = seed();
  const text = renderReceiverPrompt({ task, story, epic });
  assert.match(text, /# Task: Task/);
  assert.match(text, /## Acceptance\nSTORY-AC/);
  assert.match(text, /## Parent\nEpic — Story/);
  assert.doesNotMatch(text, /PR protocol|human review child|HITL/);
  assert.doesNotMatch(text, /Backlog: <epic-id>/);
  assert.doesNotMatch(text, /artifact/i);
  const bare = renderReceiverPrompt({
    task: { ...task, description: null },
    story: { ...story, acceptance: null },
    epic,
  });
  assert.match(bare, /\(none recorded\)/);
  assert.ok(!bare.includes("## Context"));
  // Extra keys on the input cannot leak into the prompt.
  const noisy = renderReceiverPrompt({ task: { ...task, secret: "leak" }, story, epic });
  assert.ok(!noisy.includes("leak"));
});
