import { test } from "node:test";
import assert from "node:assert/strict";
import { createSessionId } from "../../../../../../../../plugins/server/tui/winch/src/services/session.ts";

test("createSessionId uses the prefix and random hex", () => {
  assert.match(createSessionId(), /^ses_tui_[0-9a-f]{24}$/);
});
