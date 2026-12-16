// hitl.js — OpenCode v2 HITL bridge for wake children. Permission evaluate
// hooks await the winch queue; question forms become winch poll rows and are
// answered back through ctx.session.form.reply. Interactive sessions keep the
// host's native prompts.

import { DEFAULT_DISPATCH_URL } from "./dispatch.js";

export function isWakeChild(env = process.env) {
  return Boolean(
    String(env?.WINCH_WAKE_SESSION_ID ?? "").trim()
    || String(env?.WINCH_WAKE_ITEM_ID ?? "").trim(),
  );
}

function randomId(prefix = "oc") {
  const uuid = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${uuid}`;
}

function authHeaders(token) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

async function postHitl({ baseUrl, token, path, body, signal = null, fetchImpl = fetch }) {
  const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) throw new Error(data?.error ?? `hitl ${path} ${res.status}`);
  return data ?? {};
}

export function buildQuestionPollInput(form) {
  const fields = Array.isArray(form?.fields) ? form.fields : [];
  const questions = fields.map((field) => {
    const key = String(field?.key ?? "");
    const header = typeof field?.title === "string" && field.title ? field.title : key;
    const question = typeof field?.description === "string" && field.description ? field.description : header;
    const options = Array.isArray(field?.options)
      ? field.options
        .map((option) => {
          if (typeof option === "string") return option ? { label: option } : null;
          const label = option?.label ?? option?.value;
          return typeof label === "string" && label ? { label } : null;
        })
        .filter(Boolean)
      : [];
    const out = { key, question, header };
    if (options.length) out.options = options;
    if (field?.type === "multiselect") out.multiple = true;
    if (field?.custom === true) out.custom = true;
    if (field?.type) out.type = field.type;
    if (field?.required === true) out.required = true;
    return out;
  });
  return {
    title: typeof form?.title === "string" ? form.title : "Questions",
    questions,
  };
}

function coerceFormValue(type, value) {
  if (type === "number" || type === "integer") {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  }
  if (type === "boolean") {
    if (value === true || value === "true" || value === "1" || value === "yes") return true;
    if (value === false || value === "false" || value === "0" || value === "no") return false;
    return value;
  }
  return value;
}

function optionValue(field, raw) {
  const options = Array.isArray(field?.options) ? field.options : [];
  for (const option of options) {
    if (typeof option === "string") {
      if (option === raw) return option;
      continue;
    }
    const label = option?.label ?? option?.value;
    if (label === raw || option?.value === raw) return option?.value ?? option?.label ?? raw;
  }
  return raw;
}

export function mapFormAnswers(form, questionsOrInput, answers) {
  const questions = Array.isArray(questionsOrInput)
    ? questionsOrInput
    : (Array.isArray(questionsOrInput?.questions) ? questionsOrInput.questions : []);
  const fields = new Map((Array.isArray(form?.fields) ? form.fields : []).map((field) => [field?.key, field]));
  const out = {};
  for (const [answerKey, raw] of Object.entries(answers ?? {})) {
    const question = questions.find((q) => q.key === answerKey || q.question === answerKey || q.header === answerKey);
    const field = fields.get(question?.key ?? answerKey);
    if (!field) continue;
    const convert = (value) => coerceFormValue(field.type, optionValue(field, value));
    if (field.type === "multiselect" || Array.isArray(raw)) {
      const values = Array.isArray(raw) ? raw : [raw];
      out[field.key] = field.type === "multiselect"
        ? values.map(convert)
        : convert(values[0]);
    } else {
      out[field.key] = convert(raw);
    }
  }
  return out;
}

export function createOpenCodeHitlBridge({
  harness = "opencode",
  consumerId = null,
  agents = null,
  env = process.env,
  logger = console,
  fetchImpl = null,
} = {}) {
  const baseUrl = env.WINCH_DISPATCH_URL || DEFAULT_DISPATCH_URL;
  const token = String(env.WINCH_DISPATCH_TOKEN ?? "").trim() || null;
  const doFetch = (input, init) => (fetchImpl ?? fetch)(input, init);
  const agentFor = (sessionID) => {
    if (sessionID && typeof agents?.get === "function" && agents.get(sessionID)) return agents.get(sessionID);
    return String(env.WINCH_AGENT ?? "").trim() || null;
  };
  const post = (path, body, signal = null) => postHitl({ baseUrl, token, path, body, signal, fetchImpl: doFetch });
  const bridge = {
    agentFor,
    open({ kind, sessionID, toolUseId, toolName, input }) {
      return post("/hitl/open", {
        kind,
        harness,
        agentId: agentFor(sessionID),
        externalSessionId: sessionID,
        consumerId,
        toolUseId,
        toolName,
        input,
      });
    },
    async wait(id, signal = null) {
      const body = await post("/hitl/wait", { id }, signal);
      return body?.decision ?? null;
    },
    cancel(id, note = null) {
      return post("/hitl/cancel", { id, note });
    },
    async request({ kind, sessionID, toolUseId, toolName, input, signal = null, onOpened = null }) {
      const opened = await bridge.open({ kind, sessionID, toolUseId, toolName, input });
      if (opened?.id && onOpened) onOpened(opened.id);
      if (opened?.immediate) {
        return opened.decision ?? { behavior: "deny", message: "winch: permission request failed", interrupt: false };
      }
      if (!opened?.id) return { behavior: "deny", message: "winch: permission request failed", interrupt: false };
      const decision = await bridge.wait(opened.id, signal);
      return decision ?? { behavior: "deny", message: "winch: permission request disappeared", interrupt: false };
    },
  };
  return bridge;
}

export async function evaluatePermissionEvent({ event, bridge, logger = null, toolUseId = null }) {
  if (!event || event.effect !== "ask") return;
  // The question tool asks permission action "question" before creating a
  // form; the form bridge owns the operator decision, so let form creation
  // proceed and cancel/answer it there instead of double-prompting.
  if (event.action === "question") {
    event.effect = "allow";
    return;
  }
  const input = {
    action: event.action ?? null,
    resources: Array.isArray(event.resources) ? event.resources : [],
  };
  if (event.metadata && typeof event.metadata === "object") input.metadata = event.metadata;
  let decision;
  try {
    decision = await bridge.request({
      kind: "permission",
      sessionID: event.sessionID,
      toolUseId: toolUseId ?? randomId("oc-perm"),
      toolName: String(event.action ?? "permission"),
      input,
    });
  } catch (err) {
    logger?.warn?.(`winch: permission bridge failed: ${err?.message ?? err}`);
    decision = { behavior: "deny", message: `winch: permission request failed: ${err?.message ?? err}`, interrupt: false };
  }
  if (decision?.behavior === "allow") {
    event.effect = "allow";
    return;
  }
  event.effect = "deny";
  event.message = decision?.message || "winch: permission denied by operator";
}

export async function attachOpenCodeHitl({
  ctx,
  cfg = {},
  harness = "opencode",
  consumerId = null,
  agents = null,
  env = process.env,
  logger = console,
  fetchImpl = null,
} = {}) {
  if (env.WINCH_HITL_ENABLED === "0" || cfg.hitlEnabled === false) return null;
  if (!isWakeChild(env)) return null;
  const bridge = createOpenCodeHitlBridge({ harness, consumerId, agents, env, logger, fetchImpl });
  const waiters = new Map();

  if (typeof ctx?.permission?.hook === "function") {
    try {
      await ctx.permission.hook("evaluate", (event) => evaluatePermissionEvent({ event, bridge, logger }));
    } catch (err) {
      logger?.warn?.(`winch: permission hook registration failed: ${err?.message ?? err}`);
    }
  }

  const onFormCreated = (form) => {
    if (!form || form.metadata?.kind !== "question") return;
    const sessionID = String(form.sessionID ?? "").trim();
    const formID = String(form.id ?? "").trim();
    if (!sessionID || !formID || waiters.has(formID)) return;
    const controller = new AbortController();
    const input = buildQuestionPollInput(form);
    const entry = { formID, sessionID, hitlId: null, controller };
    waiters.set(formID, entry);
    const run = (async () => {
      let decision;
      try {
        const opened = await bridge.open({
          kind: "poll",
          sessionID,
          toolUseId: formID,
          toolName: "question",
          input,
        });
        if (opened?.id) entry.hitlId = opened.id;
        if (opened?.immediate) {
          decision = opened.decision;
        } else if (opened?.id) {
          decision = await bridge.wait(opened.id, controller.signal);
        } else {
          decision = { behavior: "deny", message: "winch: poll request failed", interrupt: false };
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        logger?.warn?.(`winch: poll bridge failed: ${err?.message ?? err}`);
        decision = { behavior: "deny", message: `winch: poll request failed: ${err?.message ?? err}`, interrupt: false };
      }
      if (controller.signal.aborted) return;
      if (waiters.get(formID) === entry) waiters.delete(formID);
      const formApi = ctx?.session?.form;
      if (decision?.behavior === "allow") {
        const answers = decision?.updatedInput?.answers ?? {};
        const answer = mapFormAnswers(form, input.questions, answers);
        try {
          await formApi?.reply?.({ sessionID, formID, answer });
        } catch (err) {
          logger?.warn?.(`winch: form reply failed: ${err?.message ?? err}`);
          try {
            await formApi?.cancel?.({
              sessionID,
              formID,
              message: `winch: could not deliver answer: ${err?.message ?? err}`,
            });
          } catch { /* host form already settled */ }
        }
      } else {
        const message = decision?.message || "winch: poll denied by operator";
        try {
          await formApi?.cancel?.({ sessionID, formID, message });
        } catch (err) {
          logger?.warn?.(`winch: form cancel failed: ${err?.message ?? err}`);
        }
      }
    })();
    entry.task = run
      .catch((err) => logger?.warn?.(`winch: poll handler failed: ${err?.message ?? err}`))
      .finally(() => {
        if (waiters.get(formID) === entry) waiters.delete(formID);
      });
  };

  const onFormSettled = (data) => {
    const formID = String(data?.id ?? "").trim();
    if (!formID) return;
    const entry = waiters.get(formID);
    if (!entry) return;
    entry.controller.abort();
    waiters.delete(formID);
    if (entry.hitlId) {
      void bridge.cancel(entry.hitlId, "host form settled")
        .catch((err) => logger?.warn?.(`winch: poll cancel failed: ${err?.message ?? err}`));
    }
  };

  const dispose = () => {
    for (const entry of waiters.values()) {
      entry.controller.abort();
      if (entry.hitlId) {
        void bridge.cancel(entry.hitlId, "winch session closed")
          .catch(() => { /* process is shutting down */ });
      }
    }
    waiters.clear();
  };

  return { bridge, waiters, onFormCreated, onFormSettled, dispose };
}
