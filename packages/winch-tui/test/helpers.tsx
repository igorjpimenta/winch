import { testRender } from "@opentui/solid";
import { App } from "../src/app.tsx";

export const NOW = Date.now();

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function readyRow(over = {}) {
  return {
    id: "T-10",
    taskId: "T-10",
    title: "Ready first",
    status: "ready",
    priority: 1,
    size: "m",
    ownerTeam: "core",
    executionKind: "agent",
    assigneeAgent: "builder",
    assigneeHarness: "codex",
    tags: ["code"],
    capabilities: ["code"],
    attemptCount: 0,
    rank: 1,
    storyId: "S-1",
    storyTitle: "Story one",
    storyPriority: 1,
    storyStatus: "review",
    epicId: "E-1",
    epicTitle: "Epic one",
    epicPriority: 1,
    epicStatus: "active",
    artifacts: [],
    parents: [],
    createdAt: NOW - 10_000,
    updatedAt: NOW - 2_000,
    ...over,
  };
}

function hitlRow(over = {}) {
  return {
    id: "T-20",
    taskId: "T-20",
    title: "Human review",
    status: "blocked",
    priority: 1,
    size: "m",
    ownerTeam: "core",
    executionKind: "review",
    gateType: "review",
    waitKind: "gate",
    assigneeAgent: "human",
    assigneeHarness: "human_in_the_loop",
    tags: [],
    capabilities: [],
    attemptCount: 1,
    rank: 1,
    storyId: "S-1",
    storyTitle: "Story one",
    epicId: "E-1",
    epicTitle: "Epic one",
    artifacts: [
      { label: "diff.patch", kind: "git", uri: "file:///tmp/diff.patch", via: "winch" },
    ],
    parents: [
      { id: "S-1", title: "Story one", status: "review" },
    ],
    blockedAt: NOW - 5_000,
    createdAt: NOW - 20_000,
    updatedAt: NOW - 5_000,
    ...over,
  };
}

export function makeState() {
  return {
    cursor: 101,
    queues: {
      cursor: 101,
      limit: 50,
      readyTotal: 2,
      hitlTotal: 1,
      ready: [
        readyRow(),
        readyRow({ id: "T-11", taskId: "T-11", title: "Ready second", priority: 2, rank: 2 }),
      ],
      hitl: [hitlRow()],
    },
    backlog: {
      cursor: 101,
      epics: [
        {
          id: "E-1", kind: "epic", title: "Epic one", status: "active", priority: 1,
          description: "Epic description", acceptance: "Epic acceptance", assigneeAgent: null, assigneeHarness: null,
          capabilities: [], attemptCount: 0, artifacts: [], recentEvents: [],
          deps: { outgoing: [], incoming: [] },
          stories: [
            {
              id: "S-1", kind: "story", title: "Story one", status: "review", priority: 1,
              assigneeAgent: null, assigneeHarness: null, capabilities: [], attemptCount: 0, artifacts: [], recentEvents: [],
              deps: { outgoing: [], incoming: [] },
              tasks: [
                {
                  id: "T-10", kind: "task", title: "Ready first", status: "ready", priority: 1,
                  description: "Task description for jump", acceptance: "Task acceptance", assigneeAgent: "builder", assigneeHarness: "codex",
                  capabilities: ["code"], attemptCount: 0, artifacts: [], recentEvents: [],
                  deps: { outgoing: [], incoming: [] }, children: [],
                },
                {
                  id: "T-20", kind: "task", title: "Human review", status: "blocked", priority: 1,
                  description: "Human task detail", acceptance: "Human acceptance", assigneeAgent: "human", assigneeHarness: "human_in_the_loop",
                  gateType: "review", capabilities: [], attemptCount: 1, artifacts: [], recentEvents: [],
                  deps: { outgoing: [], incoming: [] }, children: [],
                },
                {
                  id: "T-99", kind: "task", title: "Done task", status: "done", priority: 2,
                  description: "Finished", acceptance: "", assigneeAgent: null, assigneeHarness: null,
                  capabilities: [], attemptCount: 2, artifacts: [], recentEvents: [],
                  deps: { outgoing: [], incoming: [] }, children: [],
                },
              ],
            },
          ],
        },
      ],
    },
    dispatch: {
      cursor: 101,
      webhooks: [
        {
          id: "W-1",
          topic: "dispatch",
          url: "http://127.0.0.1:9999/hooks/dispatch",
          harness: "codex",
          executorId: "ex-1",
          state: "suspect",
          timeoutMs: 5000,
          failureCount: 3,
          lastError: "timeout",
          lastSeenAt: NOW - 3000,
          leaseUntil: null,
          managed: true,
          generation: 1,
          disabledAt: null,
          bearerSet: true,
        },
      ],
      deliveries: [
        {
          id: "D-1", status: "dead", admissionId: "A-1", attemptNo: 2, eventId: 100,
          consumerId: "codex:ex-1", attempts: 2, nextAt: null, lastStatus: 500, lastError: "boom",
          deliveredAt: null, settledAt: NOW - 1000, deadAt: NOW - 1000, createdAt: NOW - 4000, updatedAt: NOW - 1000,
        },
      ],
      admissions: [
        {
          id: "A-1", status: "offered", kind: "task.ready", itemId: "T-10", itemTitle: "Ready first",
          harness: "codex", agentId: "builder", eventId: 100, offers: 1, attemptNo: 1, executorId: "ex-1",
          activeConsumerId: null, leaseUntil: null, offeredAt: NOW - 2000, acceptedAt: null, createdAt: NOW - 3000, endedAt: null,
        },
      ],
      summary: {
        endpoints: { active: 1, suspect: 1, disabled: 0 },
        deliveries: { pending: 0, delivering: 0, delivered: 0, dead: 1, cancelled: 0 },
        admissions: { queued: 0, offered: 1, accepted: 0, active: 0, expired: 0, done: 0, cancelled: 0 },
      },
    },
    activity: {
      cursor: 101,
      liveAttempts: [
        {
          id: "AT-1", status: "running", itemId: "T-10", itemTitle: "Ready first", itemKind: "task", attemptNo: 1,
          harness: "codex", agentId: "builder", sessionId: "ses_agent_1", externalSessionId: "ext-1",
          consumerId: "codex:ex-1", ownerInstance: "inst-1", leaseEpoch: 1, leaseSeconds: 120,
          claimedAt: NOW - 4000, heartbeatAt: NOW - 1000, expiresAt: NOW + 60_000, gateType: null,
          gateRecord: null, resultSummary: null, result: null, endedAt: null,
        },
      ],
      attempts: [
        {
          id: "AT-0", status: "done", itemId: "T-99", itemTitle: "Done task", itemKind: "task", attemptNo: 1,
          harness: "codex", agentId: "builder", sessionId: "ses_agent_0", externalSessionId: "ext-0",
          consumerId: "codex:ex-1", ownerInstance: "inst-1", leaseEpoch: 1, leaseSeconds: 120,
          claimedAt: NOW - 9000, heartbeatAt: NOW - 5000, endedAt: NOW - 4000, resultSummary: "ok",
          gateType: null, gateRecord: null, result: { summary: "ok" }, errorType: null,
        },
      ],
      usage: [
        {
          id: 1, at: NOW - 3000, itemId: "T-99", itemKind: "task", harness: "codex", agentId: "builder",
          externalSessionId: "ext-0", sessionId: "ses_agent_0", attemptId: "AT-0", model: "gpt-test",
          tokensIn: 1200, tokensOut: 300, cacheRead: 900, costUsd: 0.02, toolCalls: 4, source: "result", turnRef: "turn-1",
        },
      ],
      usageSummary: { calls: 1, tokensIn: 1200, tokensOut: 300, cacheRead: 900, costUsd: 0.02, toolCalls: 4 },
    },
    events: [
      {
        id: 100, kind: "task.ready", at: NOW - 4000,
        item: { id: "T-10", kind: "task", title: "Ready first", status: "ready" },
        fromStatus: "backlog", toStatus: "ready", actor: "agent", actorHarness: "codex", note: "moved to ready",
        storyId: "S-1", epicId: "E-1", unblocked: [], task: null,
      },
      {
        id: 101, kind: "task.ready", at: NOW - 3000,
        item: { id: "T-11", kind: "task", title: "Ready second", status: "ready" },
        fromStatus: "backlog", toStatus: "ready", actor: "winch-tui:operator", note: "assigned",
        storyId: "S-1", epicId: "E-1", unblocked: [], task: null,
      },
    ],
    capabilities: {
      cursor: 101,
      capabilities: [
        {
          name: "repo",
          enabled: true,
          appliesTo: ["task"],
          summary: "repo worktree capabilities",
          verbs: [
            {
              verb: "bind",
              class: "bind",
              network: false,
              summary: "bind a worktree to a task",
              args: {
                type: "object",
                additionalProperties: false,
                required: ["remote"],
                properties: { remote: { type: "string" } },
              },
            },
            {
              verb: "remote_add",
              class: "admin",
              network: false,
              summary: "add a remote to a repo",
              args: { type: "object", additionalProperties: false, required: ["remote"], properties: { remote: { type: "string" } } },
            },
          ],
        },
      ],
    },
    searchItems: [],
    actionHandler: null,
    searchHandler: null,
  };
}

export function createFakeServer(opts: any = {}) {
  const state = makeState();
  if (typeof opts.mutate === "function") opts.mutate(state);
  const calls = {
    queues: 0, backlog: 0, dispatch: 0, activity: 0, events: 0, capabilities: 0, streams: 0,
    searches: [],
    actions: [],
    streamOpts: [],
  };
  const controllers = [];
  let activeController = null;

  function encoder() { return new TextEncoder(); }

  function enqueue(text) {
    if (!activeController) return false;
    try { activeController.enqueue(encoder().encode(text)); return true; } catch { return false; }
  }

  function pushSse(text) {
    return enqueue(text);
  }

  function pushHello(cursor = state.cursor) {
    return pushSse(`event: hello\ndata: ${JSON.stringify({ cursor })}\n\n`);
  }

  function pushItem(ev) {
    if (!state.events.some((e) => e.id === ev.id)) state.events.push(ev);
    state.cursor = Math.max(state.cursor, Number(ev.id));
    return pushSse(`id: ${ev.id}\nevent: item\ndata: ${JSON.stringify(ev)}\n\n`);
  }

  function pushInvalidate(scopes) {
    return pushSse(`event: invalidate\ndata: ${JSON.stringify({ scopes })}\n\n`);
  }

  function pushReset(reason, cursor = state.cursor) {
    state.cursor = cursor;
    return pushSse(`event: reset\ndata: ${JSON.stringify({ reason, cursor })}\n\n`);
  }

  async function defaultAction(action, body) {
    if (action === "hitl-resolve") {
      return { task: { id: body.taskId, status: "done" }, doneTasks: [{ id: body.taskId }], freedParents: [{ id: "S-1", status: "ready" }] };
    }
    if (action === "resume") return { task: { id: body.taskId, status: "ready" } };
    if (action === "assign") {
      return {
        task: {
          id: body.id,
          status: "ready",
          assigneeAgent: body.agent,
          assigneeHarness: body.agent ? body.harness ?? null : null,
          tags: body.tags ?? [],
        },
        warning: null,
      };
    }
    if (action === "webhook-test") {
      return { allOk: true, results: [{ ok: true, topic: body.topic ?? "dispatch", id: body.id, status: 200 }] };
    }
    if (action === "webhook-revoke") return { revoked: `${body.topic ?? "dispatch"}/${body.id}` };
    if (action === "capability-verb") {
      return {
        ...(body.itemId ? { itemId: body.itemId } : {}),
        ran: `${body.capability}.${body.verb}`,
        args: body.args ?? {},
      };
    }
    return {};
  }

  const api = {
    async getQueues(limit) {
      calls.queues += 1;
      return clone(state.queues);
    },
    async getBacklog() {
      calls.backlog += 1;
      return clone(state.backlog);
    },
    async getDispatch() {
      calls.dispatch += 1;
      return clone(state.dispatch);
    },
    async getActivity() {
      calls.activity += 1;
      return clone(state.activity);
    },
    async getEvents(since = 0, limit = 200) {
      calls.events += 1;
      const events = state.events.filter((e) => Number(e.id) > Number(since)).sort((a, b) => a.id - b.id).slice(0, limit);
      return { cursor: state.cursor, events: clone(events) };
    },
    async getCapabilities() {
      calls.capabilities += 1;
      return clone(state.capabilities);
    },
    async search(q, limit = 20, options = {}) {
      calls.searches.push({ q, limit, signal: options.signal });
      if (typeof state.searchHandler === "function") return state.searchHandler(q, limit, options);
      const needle = String(q).toLowerCase();
      const items = state.searchItems.filter((item) => `${item.id} ${item.title} ${item.status}`.toLowerCase().includes(needle));
      return { items: clone(items.slice(0, limit)) };
    },
    async postAction(action, body) {
      calls.actions.push({ action, body: clone(body) });
      if (typeof state.actionHandler === "function") return state.actionHandler(action, body);
      return { ok: true, result: await defaultAction(action, body) };
    },
    async openStream(options) {
      calls.streams += 1;
      calls.streamOpts.push({ since: options.since, lastEventId: options.lastEventId });
      const body = new ReadableStream({
        start(controller) {
          activeController = controller;
          controllers.push(controller);
          try {
            controller.enqueue(encoder().encode(`event: hello\ndata: ${JSON.stringify({ cursor: state.cursor })}\n\n`));
          } catch { /* ignore */ }
          options.signal?.addEventListener("abort", () => {
            try { controller.close(); } catch { /* ignore */ }
          });
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    },
  };

  return {
    api,
    state,
    calls,
    pushSse,
    pushHello,
    pushItem,
    pushInvalidate,
    pushReset,
    get activeController() { return activeController; },
    closeStream() {
      try { activeController?.close(); } catch { /* ignore */ }
    },
  };
}

export async function waitForText(ctx: any, text: string, opts: { timeoutMs?: number; absent?: boolean } = {}) {
  const deadline = Date.now() + (opts.timeoutMs ?? 3000);
  let frame = "";
  while (Date.now() < deadline) {
    await ctx.flush();
    frame = ctx.captureCharFrame();
    const has = frame.includes(text);
    if (opts.absent ? !has : has) return frame;
    await Bun.sleep(10);
  }
  throw new Error(`timeout waiting for ${opts.absent ? "absence of " : ""}${JSON.stringify(text)}\n--- frame ---\n${frame}`);
}

export async function renderApp(opts: any = {}) {
  const server = opts.server ?? createFakeServer(opts.serverOpts ?? {});
  const config = {
    baseUrl: opts.baseUrl ?? "http://127.0.0.1:38292",
    token: opts.token ?? "tok_test",
    agent: opts.agent ?? "operator",
    session: opts.session ?? "ses_test",
  };
  const appProps: any = {
    config,
    api: opts.api ?? server.api,
    streamOptions: opts.streamOptions ?? {},
    refetchDebounceMs: opts.refetchDebounceMs ?? 40,
    clockIntervalMs: opts.clockIntervalMs ?? 1000,
    paletteDebounceMs: opts.paletteDebounceMs ?? 20,
  };
  if (opts.reloadConfig) appProps.reloadConfig = opts.reloadConfig;
  if (opts.api) appProps.api = opts.api;
  const setup = await testRender(() => <App {...appProps} />, {
    width: opts.width ?? 120,
    height: opts.height ?? 35,
    exitOnCtrlC: false,
  });
  const ctx: any = {
    ...setup,
    server,
    frame: () => setup.captureCharFrame(),
    async wait(text: string, o: any = {}) {
      return waitForText(this, text, o);
    },
    async waitGone(text: string, o: any = {}) {
      return waitForText(this, text, { ...o, absent: true });
    },
    async key(name: string, mods: any = {}) {
      if (name === "backspace") setup.mockInput.pressBackspace(mods);
      else if (["up", "down", "left", "right"].includes(name)) setup.mockInput.pressArrow(name, mods);
      else setup.mockInput.pressKey(name, mods);
      await setup.flush();
      await Bun.sleep(5);
      await setup.flush();
    },
    async text(value: string) {
      await setup.mockInput.typeText(value);
      await setup.flush();
      await Bun.sleep(5);
      await setup.flush();
    },
    async enter() {
      setup.mockInput.pressEnter();
      await setup.flush();
      await Bun.sleep(5);
      await setup.flush();
    },
    async esc() {
      setup.mockInput.pressEscape();
      await setup.flush();
      await Bun.sleep(5);
      await setup.flush();
    },
    async tab(shift = false) {
      setup.mockInput.pressTab(shift ? { shift: true } : undefined);
      await setup.flush();
      await Bun.sleep(5);
      await setup.flush();
    },
    async sleep(ms: number) {
      await Bun.sleep(ms);
      await setup.flush();
    },
    async resize(w: number, h: number) {
      setup.resize(w, h);
      await setup.flush();
      await Bun.sleep(10);
      await setup.flush();
    },
  };
  await waitForText(ctx, opts.waitText ?? (opts.token === "" ? "Operator token missing" : "1 Queues"), { timeoutMs: opts.timeoutMs ?? 4000 });
  return ctx;
}

export async function mountTracked(ctx: any, cleanups: Array<() => any>, opts: any = {}) {
  const setup = await renderApp(opts);
  cleanups.push(() => setup.dispose());
  return setup;
}
