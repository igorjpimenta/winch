// usage.js — pure usage mapping shared by the in-process mod and the headless
// wake runner. Pure so the hooks module can import it; no Node globals.

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function hasNumbers(usage) {
  return usage.tokensIn !== null
    || usage.tokensOut !== null
    || usage.cacheRead !== null
    || usage.costUsd !== null;
}

// turn.complete carries the turn's summed token counts and last model.
export function usageFromTurnComplete(event, { harness, agent, session } = {}) {
  const raw = event?.usage;
  if (!raw || typeof raw !== "object") return null;
  const usage = {
    model: typeof raw.model === "string" && raw.model.trim() !== "" ? raw.model.trim() : null,
    tokensIn: num(raw.input_tokens ?? raw.inputTokens ?? raw.tokensIn),
    tokensOut: num(raw.output_tokens ?? raw.outputTokens ?? raw.tokensOut),
    cacheRead: num(raw.cache_read_input_tokens ?? raw.cacheRead ?? raw.cachedTokens),
    costUsd: num(raw.cost_usd ?? raw.costUsd),
  };
  if (!hasNumbers(usage)) return null;
  const turnRef = typeof event?.turnId === "string" && event.turnId.trim() !== "" ? event.turnId.trim() : null;
  return usageBody({ harness, agent, session, usage, turnRef });
}

// Headless `claude -p --output-format json` result. `costUsd` is the delta to
// report when the caller tracks cumulative resumed totals.
export function usageFromHeadlessResult(result, { costUsd = null, harness, agent, session } = {}) {
  if (!result || typeof result !== "object") return null;
  const raw = result.usage && typeof result.usage === "object" ? result.usage : {};
  const models = result.modelUsage && typeof result.modelUsage === "object"
    ? Object.keys(result.modelUsage)
    : [];
  const usage = {
    model: typeof raw.model === "string" && raw.model.trim() !== ""
      ? raw.model.trim()
      : (models.length === 1 ? models[0] : null),
    tokensIn: num(raw.input_tokens ?? raw.inputTokens ?? raw.tokensIn),
    tokensOut: num(raw.output_tokens ?? raw.outputTokens ?? raw.tokensOut),
    cacheRead: num(raw.cache_read_input_tokens ?? raw.cacheRead),
    costUsd: costUsd !== null ? num(costUsd) : num(result.total_cost_usd),
  };
  if (!hasNumbers(usage)) return null;
  const turnRef = typeof result.uuid === "string" && result.uuid.trim() !== ""
    ? result.uuid.trim()
    : null;
  return usageBody({ harness, agent, session, usage, turnRef });
}

// The winch server keys sessions by `<harness>:<agent>:<external session>`.
export function usageBody({ harness, agent, session, usage, turnRef }) {
  if (!harness || !agent || !session || !usage) return null;
  return { sessionKey: `${harness}:${agent}:${session}`, turnRef: turnRef ?? null, usage };
}

// Bounded membership set: keeps dedupe/engagement keys from growing forever.
export function remember(seen, key, max = 1000) {
  if (!key) return true;
  if (seen.has(key)) return false;
  seen.add(key);
  if (seen.size > max) seen.delete(seen.values().next().value);
  return true;
}

// Parse the final JSON result object from headless stdout.
export function parseHeadlessResult(stdout) {
  const text = typeof stdout === "string" ? stdout.trim() : "";
  if (!text) return null;
  const tryValue = (value) => {
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i--) {
        if (value[i] && typeof value[i] === "object" && value[i].type === "result") return value[i];
      }
      return null;
    }
    return value && typeof value === "object" && value.type === "result" ? value : null;
  };
  try {
    const whole = tryValue(JSON.parse(text));
    if (whole) return whole;
  } catch { /* fall through to line scan */ }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const value = tryValue(JSON.parse(line));
      if (value) return value;
    } catch { /* skip non-JSON line */ }
  }
  return null;
}

// Only Claude's explicit missing-session / invalid-resume signals justify a
// fresh child; a generic non-zero exit leaves the retry to recovery.
const INVALID_RESUME_PATTERNS = [
  /No conversation found with session ID:/i,
  /Failed to resume the conversation/i,
  /Failed to resume session/i,
];

export function isInvalidResumeSignal(...texts) {
  return texts.some((text) => typeof text === "string"
    && INVALID_RESUME_PATTERNS.some((pattern) => pattern.test(text)));
}
