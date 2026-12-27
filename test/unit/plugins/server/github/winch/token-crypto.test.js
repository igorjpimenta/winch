import { test } from "node:test";
import assert from "node:assert/strict";
import {
  decodeTokenPayload,
  decryptToken,
  encodeTokenPayload,
  encryptToken,
  validBase64Key,
} from "../../../../../../plugins/server/github/winch/token-crypto.js";
import { HOST, parseTokenKey, writeTokenRow } from "../../../../../../plugins/server/github/winch/tokens.js";
import { TOKEN_KEY, makePluginStore, withEnv } from "./_helpers.js";

const KEY = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }).key;

test("validBase64Key accepts canonical 32-byte base64 and rejects others", () => {
  const raw = Buffer.from(TOKEN_KEY, "hex").toString("base64");
  assert.equal(Buffer.isBuffer(validBase64Key(raw)), true);
  assert.equal(validBase64Key(raw).length, 32);
  assert.equal(validBase64Key(raw.slice(0, 40)), null);
  assert.equal(validBase64Key(TOKEN_KEY), null);
});

test("encryptToken/decryptToken round-trip through the AAD-bound ciphertext", () => {
  const encrypted = encryptToken("gho_roundtrip", KEY, HOST);
  assert.notEqual(encrypted.token_ciphertext, "gho_roundtrip");
  assert.equal(decryptToken(encrypted, KEY, HOST), "gho_roundtrip");
  assert.throws(() => decryptToken(encrypted, KEY, "other.example"), /authenticate data/);
  assert.throws(() => encryptToken("x", Buffer.alloc(16)), /32 bytes/);
});

test("encodeTokenPayload normalizes optional fields and versions the payload", () => {
  const text = encodeTokenPayload({ token: "gho_x", tokenType: "bearer", tokenExpiresAt: 1234.7 });
  const data = JSON.parse(text);
  assert.equal(data.v, 2);
  assert.equal(data.token, "gho_x");
  assert.equal(data.tokenType, "bearer");
  assert.equal(data.tokenExpiresAt, 1234);
  assert.equal(data.refreshToken, null);
  assert.equal(decodeTokenPayload("raw-legacy-token").token, "raw-legacy-token");
  assert.throws(() => decodeTokenPayload(""), /empty token payload/);
  assert.throws(() => decodeTokenPayload("{}"), /malformed token payload/);
});

test("payload written through tokens.js decrypts via token-crypto directly", async (t) => {
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const { store } = await makePluginStore(t);
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_direct", keyInfo, at: 500 });
  const row = store.db.prepare("SELECT * FROM github_tokens WHERE host=?").get(HOST);
  assert.equal(decodeTokenPayload(decryptToken(row, keyInfo.key, HOST)).token, "gho_direct");
});
