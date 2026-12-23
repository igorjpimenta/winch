import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const pkgDir = path.join(import.meta.dir, "..");
const binPath = path.join(pkgDir, "bin", "winch-tui.js");

test("bin launcher resolves Solid's client runtime under Bun", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "winch-tui-bin-"));
  try {
    mkdirSync(path.join(dir, "bin"));
    mkdirSync(path.join(dir, "dist"));
    copyFileSync(binPath, path.join(dir, "bin", "winch-tui.js"));
    symlinkSync(path.join(pkgDir, "node_modules"), path.join(dir, "node_modules"), "dir");
    writeFileSync(
      path.join(dir, "dist", "cli.js"),
      'import { createEffect } from "solid-js";\nconsole.log(createEffect.toString().includes("runEffects") ? "client" : "server");\n',
    );
    const tools = path.join(dir, "tools");
    mkdirSync(tools);
    symlinkSync(process.execPath, path.join(tools, "bun"));
    const proc = Bun.spawnSync(["/bin/sh", path.join(dir, "bin", "winch-tui.js")], {
      cwd: dir,
      env: { ...process.env, PATH: `${tools}:${process.env.PATH ?? ""}` },
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("client");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
