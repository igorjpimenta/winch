import { test, expect } from "bun:test";
import { renderApp } from "./helpers.tsx";

test("backlog: terminal toggle, folds, epic picker and selection detail", async () => {
  const app = await renderApp();
  try {
    await app.key("2");
    await app.wait("Epic one");
    const frame0 = app.frame();
    expect(frame0).toContain("Ready first");
    expect(frame0).toContain("Human review");
    expect(frame0).not.toContain("Done task");
    await app.key("t");
    await app.wait("Done task");
    await app.key("t");
    await app.waitGone("Done task");
    // initial selection is epic E-1; fold it
    await app.key("h");
    await app.sleep(30);
    expect(app.frame()).not.toContain("Ready first");
    await app.key("l");
    await app.wait("Ready first");
    // move to story S-1 and fold/unfold
    await app.key("j");
    await app.key("h");
    await app.sleep(30);
    expect(app.frame()).not.toContain("Human review");
    await app.key("l");
    await app.wait("Human review");
    // epic picker opens and choosing E-1 keeps rows
    await app.key("e");
    await app.wait("Filter by epic");
    await app.enter();
    await app.waitGone("Filter by epic");
    expect(app.frame()).toContain("Epic one");
  } finally {
    await app.dispose();
  }
});

test("activity sub-tabs cycle and remember per-tab state", async () => {
  const app = await renderApp();
  try {
    await app.key("4");
    await app.wait("AT-1");
    expect(app.frame()).toContain("Live");
    await app.key("]");
    await app.wait("AT-0");
    expect(app.frame()).toContain("Attempts");
    await app.key("]");
    await app.wait("gpt-test");
    expect(app.frame()).toContain("Usage");
    await app.key("1");
    await app.wait("Human review");
    await app.key("4");
    await app.wait("gpt-test");
  } finally {
    await app.dispose();
  }
});
