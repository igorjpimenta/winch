// manifest.test.js — strict fixed-manifest parsing, CalVer pins and package
// metadata resolution shared by loader and doctor.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  MANIFEST_VERSION_RE,
  parseJsonStrict,
  validateManifest,
  readManifestFile,
} from "../../../../src/plugins/manifest.js";

test("manifest accepts exact CalVer pins and rejects ranges, tags and padded versions", () => {
  assert.equal(MANIFEST_VERSION_RE.test("2026.12.18-beta.1"), true);
  assert.equal(MANIFEST_VERSION_RE.test("2026.12.16"), true);
  for (const bad of ["^2026.12.16", "beta", "latest", "2026.12.01", "2026.13.1", "2026.12.16-beta 1"]) {
    assert.equal(MANIFEST_VERSION_RE.test(bad), false, bad);
  }
  const entries = validateManifest({
    plugins: {
      "@igorjpimenta/winch-github": "2026.12.18-beta.1",
      "/tmp/local-plugin": "2026.12.16",
    },
  }, "/x/plugins.json", { home: "/home/u" });
  assert.equal(entries.length, 2);
  assert.equal(
    entries[0].packageDir.split(path.sep).join("/"),
    "/home/u/.winch/node_modules/@igorjpimenta/winch-github",
  );
  assert.equal(entries[1].absolute, true);
});

test("manifest refuses wrong shapes, bad keys and version syntax", () => {
  assert.throws(() => validateManifest({}, "p"), /"plugins"/);
  assert.throws(() => validateManifest({ plugins: [] }, "p"), /"plugins"/);
  assert.throws(() => validateManifest({ plugins: { "relative/path": "2026.12.16" } }, "p"), /package name or absolute path/);
  assert.throws(() => validateManifest({ plugins: { "@x/y": 20261216 } }, "p"), /exact CalVer/);
  assert.throws(() => validateManifest({ plugins: { "@x/y": "^2026.12.16" } }, "p"), /exact CalVer/);
});

test("strict JSON rejects duplicate keys and trailing data", () => {
  assert.deepEqual(parseJsonStrict('{"a":1,"b":[true,null]}'), { a: 1, b: [true, null] });
  assert.throws(() => parseJsonStrict('{"plugins":{},"plugins":{}}'), /duplicate key/);
  assert.throws(() => parseJsonStrict('{"a":1} x'), /trailing data/);
});

test("absent manifest reads as no plugins; malformed manifest throws with its path", (t) => {
  const missing = readManifestFile({
    home: "/nonexistent-home",
    manifestPath: "/nonexistent-home/.winch/plugins.json",
  });
  assert.equal(missing.exists, false);
  assert.deepEqual(missing.entries, []);

  const fsImpl = {
    existsSync: () => true,
    readFileSync: () => '{"plugins":{"@x/y":"latest"}}',
  };
  assert.throws(
    () => readManifestFile({ manifestPath: "/tmp/p.json", fsImpl }),
    /\/tmp\/p\.json: plugin "@x\/y" pin must be an exact CalVer/,
  );
});
