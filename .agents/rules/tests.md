# Testing priorities and structure

**Ownership:** [`test/AGENTS.md`](../../test/AGENTS.md) is the contract — where
tests live, the unit-mirror policy, e2e naming, fixtures, discovery. This file
is the **what and how well**: which changes need a test, what a test must
prove, and the risk order to spend coverage on. Where the two disagree,
`test/AGENTS.md` wins.

Runner: `npm test` (`node --test`, `node:assert/strict`), green on CI for
ubuntu, macos and windows before a PR merges.

## What needs a test

- **Every new MCP tool, store transition, config parser and dispatch
  behaviour** ships with its test in the same PR.
- **Every bug fix** ships with a test that reproduces the bug and fails before
  the fix.
- **Every behaviour change** updates the test that pinned the old behaviour —
  a green suite after a semantics change means a missed test.
- **A source file rename/delete moves its mirrored test** in the same change
  (`test/AGENTS.md`, enforced by `scripts/check-unit-mirrors.mjs`).

## Risk order

Spend the first coverage here; a silent failure costs the most:

1. **Claim and CAS races** — one winner, lease expiry, release and re-claim,
   one attempt per item (`test/unit/src/store/claims.test.js`,
   `race.test.js` are the patterns).
2. **The dependency DAG** — cycle rejection, cancelled deps counting as
   resolved, unblock-on-close ordering (`src/store/deps/`).
3. **Identity refusal** — an unnamed harness refuses construction, an
   unstamped call refuses execution, no default ever kicks in
   (`src/identity/index.js`); model-supplied identity never survives the
   adapter stamp (`plugins/adapters/AGENTS.md`).
4. **Gate and resume semantics** — one resume per gate, actor-checked, the
   parent parked until its review child resolves. The HITL reserved pair
   (`human`, `human_in_the_loop`) is never routed as a caller and never
   woken.
5. **Dispatch delivery** — envelope correctness, retry/backoff, dedup in
   flight, one bad consumer not killing the fan-out. `no_route` warnings fire
   for unroutable wakes, and `WINCH_DISPATCH_URL` matches the dispatch
   server's port — a mismatch stalls wakes silently.
6. **Packaging boundaries** — `test/unit/package.test.js` and the adapter
   enumeration in `test/unit/plugins/adapters/shared/tool-use.test.js` guard
   what ships in each tarball; never weaken them.
7. **Migrations** — append-only ledger, checksum refusal, plugin rollback
   (`.migrations/AGENTS.md`, `plugins/server/AGENTS.md`).

## What a case must cover

For each behaviour: valid input, invalid input, the limit, each distinct
refusal reason, what was written — and what was **not** written (no second
attempt row, no event for the no-op). Pin the refusal **code** the caller
branches on (README's refusal-code contract), not just the message.

## Structure of a test

- **Arrange, Act, Assert**, one blank line between blocks; the Act is one call.
- **One behaviour per test.** Variations of the same behaviour are separate
  `test()` calls; different behaviours never share one.
- **Names are English sentences** describing behaviour:
  `claim is CAS — first wins, loser gets null, re-claim after release wins`.
- A comment above the test, in English, only when *why this scenario* is not
  obvious from the name; test files keep their one-line header saying which
  module and behaviours they cover.
- Expected values are written **literally** in the test, never recomputed with
  the code under test.
- Assert on the returned value **and** on persisted side effects — query the
  store directly (as the existing tests query `item_events`).

```js
// claim.test.js — claim is CAS: one winner, the loser gets null.
import test from "node:test";
import assert from "node:assert/strict";
import { makeStore, seedHierarchy, eventsFor } from "./_helpers.js";

test("claim is CAS — first wins, loser gets null", (t) => {
  const store = makeStore(t);
  const { task } = seedHierarchy(store);

  const first = store.task.claim({ id: task.id, agentId: "agent-a" });
  const second = store.task.claim({ id: task.id, agentId: "agent-b" });

  assert.equal(first.assigned, "agent-a");
  assert.equal(second, null);
  assert.equal(eventsFor(store, task.id).at(-1).note, "claim");
});
```

## The real store, no fakes of it

- Unit tests run against a **real `better-sqlite3` file in a temp directory**
  (`makeStore` / `makeHarness` fixtures): migrations, transactions and
  constraints are part of what is tested. There is no in-memory fake and none
  should be added — it would not catch a broken migration or a lost
  `BEGIN IMMEDIATE`.
- **Mock only at process boundaries** and only when the test needs them: network,
  third-party binaries, subprocesses. Nothing inside `src/store/` or
  `src/tools/` is monkey-patched.
- Each test owns its temp store or directory and cleans it in `t.after`; never
  touch `~/.winch` or a store path from config.

## Fixtures

Extend, don't duplicate: `test/unit/src/store/_helpers.js` (temp stores,
`seedHierarchy`, `eventsFor`) and `test/unit/src/tools/_harness.js` (store plus
tool handlers, identity constants, `seedReadyTask`). A new scenario shape is a
new seed helper **in that file**, not a copy-pasted epic/story/task block.
Shared fixtures keep the `_` prefix and are never named `*.test.js`
(`test/AGENTS.md`).

## Determinism

No network, no live model, no `sleep` waiting for time to pass. Time-dependent
behaviour is driven through the module's own clock or parameter. Opt-in
roundtrips needing a model or credentials live in `scripts/` and are never part
of `npm test`.

## Commands

```bash
npm test                                              # full suite (what CI runs)
node --test test/unit/src/store/claims.test.js        # one file
node --test --test-name-pattern "CAS"                 # one behaviour
node scripts/check-unit-mirrors.mjs                   # mirror policy (CI runs it)
```

There is no coverage tool; coverage is a reviewer question — "are the new
lines exercised by a test that verifies the result?"
