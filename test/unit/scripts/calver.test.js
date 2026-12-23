// calver.test.js — calver.mjs: shared CalVer version problems and date helpers.
import test from "node:test";
import assert from "node:assert/strict";
import { calverIsoDate, calverVersionProblems, zeroPaddedCore } from "../../../scripts/calver.mjs";

test("shared CalVer problems cover format, beta.0, calendar dates and the future", () => {
  assert.deepEqual(calverVersionProblems("2026.12.21-beta.1", { today: "2026-12-21" }), []);
  assert.match(calverVersionProblems("2026.12.x", { today: "2026-12-21" }).join("\n"), /not a valid CalVer pin/);
  assert.match(calverVersionProblems("2026.12.21-beta.0", { today: "2026-12-21" }).join("\n"), /start at beta\.1/);
  assert.match(calverVersionProblems("2026.2.31-beta.1", { today: "2026-12-21" }).join("\n"), /not a real calendar date/);
  assert.match(calverVersionProblems("2026.12.22-beta.1", { today: "2026-12-21" }).join("\n"), /in the future/);
});

test("shared date helpers normalize zero-padded cores and dotted dates", () => {
  assert.equal(zeroPaddedCore("2026.12.03"), "2026.12.3");
  assert.equal(zeroPaddedCore("2026.12.3"), null);
  assert.equal(calverIsoDate("2026.12.21-beta.1"), "2026-12-21");
});
