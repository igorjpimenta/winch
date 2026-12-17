import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AAD_PREFIX,
  assertUsableCredentials,
  decryptToken,
  deleteTokenRow,
  encryptToken,
  evaluateCredentials,
  markTokenInvalidated,
  parseTokenKey,
  readTokenRow,
  writeRefreshedTokenRow,
  writeTokenRow,
} from "../../../../../../plugins/server/github/winch/tokens.js";
import { TOKEN_KEY, makePluginStore, withEnv } from "./_helpers.js";

test("key parsing accepts 32-byte hex and base64 only", () => {
  const hex = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  assert.equal(hex.ok, true);
  assert.equal(hex.key.length, 32);
  assert.match(hex.fingerprint, /^[0-9a-f]{16}$/);

  const b64 = Buffer.from(TOKEN_KEY, "hex").toString("base64");
  const fromB64 = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: b64 });
  assert.equal(fromB64.ok, true);
  assert.equal(fromB64.fingerprint, hex.fingerprint);

  assert.equal(parseTokenKey({}).reason, "token_key_missing");
  assert.equal(parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: "short" }).reason, "token_key_invalid");
  assert.equal(parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: "zz".repeat(32) }).reason, "token_key_invalid");
});

test("AES-256-GCM uses a fresh IV, binds host AAD and rejects tampering or wrong keys", () => {
  const key = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY }).key;
  const a = encryptToken("gho_secret", key, "github.com");
  const b = encryptToken("gho_secret", key, "github.com");
  assert.notEqual(a.token_iv, b.token_iv);
  assert.notEqual(a.token_ciphertext, "gho_secret");
  assert.equal(decryptToken(a, key, "github.com"), "gho_secret");
  assert.equal(AAD_PREFIX + "github.com", "winch-github-token:v1:github.com");
  assert.throws(() => decryptToken(a, key, "ghe.example.com"));
  const tampered = { ...a, token_ciphertext: Buffer.from("x").toString("base64") };
  assert.throws(() => decryptToken(tampered, key, "github.com"));
  const otherKey = Buffer.alloc(32, 2);
  assert.throws(() => decryptToken(a, otherKey, "github.com"));
});

test("token rows encrypt at rest, invalidate, delete and re-evaluate after replacement", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const keyInfo = parseTokenKey({ WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  writeTokenRow(store, { token: "gho_plain_token", accountLogin: "acme", keyInfo, at: 1000 });
  const row = readTokenRow(store);
  assert.equal(row.account_login, "acme");
  assert.equal(row.key_fingerprint, keyInfo.fingerprint);
  assert.equal(JSON.stringify(row).includes("gho_plain_token"), false);
  assert.equal(JSON.stringify(row).includes("gho_plain"), false);

  let state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } });
  assert.equal(state.connected, true);
  assert.equal(state.disabled, false);
  assert.equal(state.token, "gho_plain_token");
  assert.equal(assertUsableCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } }).token, "gho_plain_token");

  markTokenInvalidated(store, "github.com", "token_rejected", 2000);
  state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } });
  assert.equal(state.disabled, true);
  assert.equal(state.connected, false);
  assert.equal(state.reason, "token_rejected");
  assert.throws(() => assertUsableCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } }), /plugin disabled: token_rejected/);

  // Login replaces the invalidated row and clears invalidation.
  writeTokenRow(store, { token: "gho_new_token", accountLogin: "acme", keyInfo, at: 3000 });
  assert.equal(evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } }).connected, true);

  // A rotated key cannot decrypt the existing row.
  const rotated = "22".repeat(32);
  state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: rotated } });
  assert.equal(state.disabled, true);
  assert.equal(state.reason, "token_undecryptable");
  assert.equal(deleteTokenRow(store), true);
  assert.equal(deleteTokenRow(store), false);

  // Missing token with valid key disables the plugin until login.
  state = evaluateCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } });
  assert.equal(state.connected, false);
  assert.equal(state.disabled, true);
  assert.equal(state.reason, "unauthenticated");
  assert.equal(state.unauthenticated, true);
  assert.throws(
    () => assertUsableCredentials({ store, env: { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY } }),
    (err) => err.code === "plugin_disabled" && err.reason === "unauthenticated" &&
      /plugin disabled: unauthenticated/.test(err.message),
  );

  state = evaluateCredentials({ store, env: {} });
  assert.equal(state.disabled, true);
  assert.equal(state.reason, "token_key_missing");
});

test("token rows encrypt refresh credentials and expiry metadata and refresh writes are compare-and-swap", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const env = { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY };
  const keyInfo = parseTokenKey(env);
  writeTokenRow(store, {
    token: "gho_access_token",
    refreshToken: "ghr_refresh_token",
    tokenExpiresAt: 1_000_000,
    refreshTokenExpiresAt: 9_000_000,
    scope: "repo read:user",
    tokenType: "bearer",
    accountLogin: "acme",
    keyInfo,
    at: 1000,
  });
  const row = readTokenRow(store);
  const serialized = JSON.stringify(row);
  for (const secret of ["gho_access_token", "ghr_refresh_token"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  let state = evaluateCredentials({ store, env });
  assert.equal(state.connected, true);
  assert.equal(state.token, "gho_access_token");
  assert.equal(state.refreshToken, "ghr_refresh_token");
  assert.equal(state.tokenExpiresAt, 1_000_000);
  assert.equal(state.refreshTokenExpiresAt, 9_000_000);
  assert.equal(state.scope, "repo read:user");
  assert.equal(state.tokenType, "bearer");

  const oldCiphertext = row.token_ciphertext;
  assert.equal(
    writeRefreshedTokenRow(store, {
      expectedTokenCiphertext: "stale-ciphertext",
      token: "gho_wrong",
      refreshToken: "ghr_wrong",
      keyInfo,
      at: 2000,
    }),
    false,
  );
  assert.equal(evaluateCredentials({ store, env }).token, "gho_access_token");

  assert.equal(
    writeRefreshedTokenRow(store, {
      expectedTokenCiphertext: oldCiphertext,
      token: "gho_rotated",
      refreshToken: "ghr_rotated",
      tokenExpiresAt: 2_000_000,
      refreshTokenExpiresAt: 10_000_000,
      scope: "repo",
      tokenType: "bearer",
      keyInfo,
      at: 3000,
    }),
    true,
  );
  state = evaluateCredentials({ store, env });
  assert.equal(state.token, "gho_rotated");
  assert.equal(state.refreshToken, "ghr_rotated");
  assert.equal(state.tokenExpiresAt, 2_000_000);
  assert.equal(state.refreshTokenExpiresAt, 10_000_000);
  assert.equal(state.row.account_login, "acme");
  const rotatedSerialized = JSON.stringify(readTokenRow(store));
  for (const secret of ["gho_rotated", "ghr_rotated"]) {
    assert.equal(rotatedSerialized.includes(secret), false, secret);
  }
});

test("legacy plaintext token rows evaluate without expiry or refresh credentials", async (t) => {
  const { store } = await makePluginStore(t);
  withEnv(t, { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY });
  const env = { WINCH_GITHUB_TOKEN_KEY: TOKEN_KEY };
  const keyInfo = parseTokenKey(env);
  const encrypted = encryptToken("gho_legacy_token", keyInfo.key, "github.com");
  store.db.prepare(`
    INSERT INTO github_tokens(
      host, account_login, token_ciphertext, token_iv, token_tag,
      key_fingerprint, invalidated_at, invalidated_reason, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)
  `).run(
    "github.com",
    "acme",
    encrypted.token_ciphertext,
    encrypted.token_iv,
    encrypted.token_tag,
    keyInfo.fingerprint,
    1000,
  );
  const state = evaluateCredentials({ store, env });
  assert.equal(state.connected, true);
  assert.equal(state.token, "gho_legacy_token");
  assert.equal(state.refreshToken, null);
  assert.equal(state.tokenExpiresAt, null);
  assert.equal(state.refreshTokenExpiresAt, null);
  assert.equal(state.scope, null);
});
