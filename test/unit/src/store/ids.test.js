import { test } from "node:test";
import assert from "node:assert/strict";
import {
  newItemId,
  newAttemptId,
  newSessionId,
  newArtifactId,
  newAdmissionId,
  newWorkspaceId,
  newCheckoutId,
  newMcpTokenId,
} from "../../../../src/store/ids.js";

const generators = [
  ["ITM-", newItemId],
  ["ATT-", newAttemptId],
  ["SES-", newSessionId],
  ["ART-", newArtifactId],
  ["ADM-", newAdmissionId],
  ["WS-", newWorkspaceId],
  ["CHK-", newCheckoutId],
  ["MTK-", newMcpTokenId],
];

test("each id generator prefixes an eight-character unambiguous suffix", () => {
  for (const [prefix, generate] of generators) {
    const id = generate();
    assert.ok(id.startsWith(prefix), `${id} starts with ${prefix}`);
    const suffix = id.slice(prefix.length);
    assert.equal(suffix.length, 8);
    assert.match(suffix, /^[abcdefghijkmnopqrstuvwxyz23456789]{8}$/);
    assert.doesNotMatch(suffix, /[l01]/);
  }
});

test("generated ids are unique within each generator", () => {
  for (const [, generate] of generators) {
    const ids = new Set(Array.from({ length: 250 }, () => generate()));
    assert.equal(ids.size, 250);
  }
});
