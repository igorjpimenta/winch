// tool-use.js — detect agent shell invocations of `gh` and report them to
// winch's POST /tool-use endpoint. Canonical copy: every adapter ships the
// same file (parity is enforced by test/unit/plugins/adapters/shared/tool-use.test.js).

const TOOL_USE_PATH = "/tool-use";
const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_DISPATCH_URL = "http://127.0.0.1:38293";
const MAX_COMMAND_LENGTH = 4000;
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const WRAPPERS = new Set(["sudo", "command", "exec", "env", "time", "nohup", "nice", "xargs", "stdbuf", "timeout", "builtin"]);

function basename(word) {
  return String(word).split(/[\\/]/).pop().toLowerCase();
}

function extractBalanced(command, start) {
  let depth = 1;
  let quote = null;
  for (let i = start; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { inner: command.slice(start, i), end: i };
    }
  }
  return { inner: command.slice(start), end: command.length - 1 };
}

// Splits a shell string into command segments and the contents of any
// command substitutions, respecting quotes and escapes. Operators inside
// quotes stay data, except `$(...)` and backticks which execute.
// Scan state for one split pass; the readers below advance the index and
// mutate it in place.
function splitCommand(command) {
  const state = { segments: [], substitutions: [], tokens: [], token: "", hasToken: false, quote: null };
  const pushToken = () => {
    if (state.hasToken) { state.tokens.push(state.token); state.token = ""; state.hasToken = false; }
  };
  const pushSegment = () => {
    pushToken();
    if (state.tokens.length) { state.segments.push(state.tokens); state.tokens = []; }
  };
  for (let i = 0; i < command.length;) {
    if (state.quote !== null) i = readQuoted(command, i, state);
    else i = readBare(command, i, state, pushToken, pushSegment);
  }
  pushSegment();
  return { segments: state.segments, substitutions: state.substitutions };
}

// One character inside quotes: operators stay data, but `$(...)` and backticks execute even in double quotes. Returns the next scan index.
function readQuoted(command, i, state) {
  const ch = command[i];
  if (state.quote === "'") {
    if (ch === "'") state.quote = null;
    else { state.token += ch; state.hasToken = true; }
    return i + 1;
  }
  if (ch === '"') { state.quote = null; return i + 1; }
  if (ch === "\\" && i + 1 < command.length) { state.token += command[i + 1]; state.hasToken = true; return i + 2; }
  if (ch === "$" && command[i + 1] === "(") {
    const sub = extractBalanced(command, i + 2);
    state.substitutions.push(sub.inner);
    state.token += "$()";
    state.hasToken = true;
    return sub.end + 1;
  }
  if (ch === "`") {
    const end = command.indexOf("`", i + 1);
    if (end !== -1) {
      state.substitutions.push(command.slice(i + 1, end));
      state.token += "``";
      state.hasToken = true;
      return end + 1;
    }
  }
  state.token += ch;
  state.hasToken = true;
  return i + 1;
}

// One bare (unquoted) character: quote openers, escapes, substitutions and segment operators. Returns the next scan index.
function readBare(command, i, state, pushToken, pushSegment) {
  const ch = command[i];
  if (ch === "'" || ch === '"') { state.quote = ch; state.hasToken = true; return i + 1; }
  if (ch === "\\" && i + 1 < command.length) { state.token += command[i + 1]; state.hasToken = true; return i + 2; }
  if (ch === "$" && command[i + 1] === "(") {
    const sub = extractBalanced(command, i + 2);
    state.substitutions.push(sub.inner);
    state.token += "$()";
    state.hasToken = true;
    return sub.end + 1;
  }
  if (ch === "`") {
    const end = command.indexOf("`", i + 1);
    if (end !== -1) {
      state.substitutions.push(command.slice(i + 1, end));
      state.token += "``";
      state.hasToken = true;
      return end + 1;
    }
  }
  if (ch === "&" && command[i + 1] === "&") { pushSegment(); return i + 2; }
  if (ch === "&" && (command[i - 1] === ">" || command[i - 1] === "<" || command[i + 1] === ">")) { state.token += ch; state.hasToken = true; return i + 1; }
  if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "\r" || ch === "(" || ch === ")") { pushSegment(); return i + 1; }
  if (ch === " " || ch === "\t") { pushToken(); return i + 1; }
  state.token += ch;
  state.hasToken = true;
  return i + 1;
}

function isAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isRedirection(token) {
  return /^(?:\d*)?(?:&>>?|>>?|<)/.test(token);
}

// Returns the index of the first token that names the program after leading
// assignments, redirections and transparent wrappers.
function commandIndex(tokens) {
  let i = 0;
  for (;;) {
    while (i < tokens.length && (isAssignment(tokens[i]) || isRedirection(tokens[i]))) {
      if (/^(?:\d*)?(?:&>>?|>>?|<)$/.test(tokens[i])) i++;
      i++;
    }
    if (i >= tokens.length) return i;
    const base = basename(tokens[i]);
    if (!WRAPPERS.has(base)) return i;
    i++;
    while (i < tokens.length && (tokens[i].startsWith("-") || isAssignment(tokens[i]))) i++;
    if (base === "timeout" && i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[i])) i++;
  }
}

function segmentUsesGh(tokens, depth) {
  const i = commandIndex(tokens);
  if (i >= tokens.length) return false;
  const base = basename(tokens[i]);
  if (base === "gh" || base === "gh.exe") return true;
  if (SHELLS.has(base)) {
    for (let j = i + 1; j < tokens.length; j++) {
      const arg = tokens[j];
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) {
        const script = tokens[j + 1];
        return !!script && commandUsesGh(script, depth + 1);
      }
      if (!arg.startsWith("-")) break;
    }
    return false;
  }
  if (base === "eval") {
    const rest = tokens.slice(i + 1).join(" ");
    return !!rest && commandUsesGh(rest, depth + 1);
  }
  return false;
}

export function commandUsesGh(command, depth = 0) {
  if (depth > 8 || typeof command !== "string" || !command.trim()) return false;
  const { segments, substitutions } = splitCommand(command);
  for (const tokens of segments) {
    if (segmentUsesGh(tokens, depth)) return true;
  }
  for (const inner of substitutions) {
    if (commandUsesGh(inner, depth + 1)) return true;
  }
  return false;
}

function commandFromArgs(args) {
  if (typeof args === "string") return args;
  if (!args || typeof args !== "object") return null;
  for (const key of ["command", "cmd", "script"]) {
    if (typeof args[key] === "string") return args[key];
  }
  return null;
}

export function detectGhInvocation(toolName, args) {
  const command = commandFromArgs(args);
  if (!command || !commandUsesGh(command)) return null;
  return { tool: "gh", command: command.trim().slice(0, MAX_COMMAND_LENGTH) };
}

export function toolUseBody({ harness, agent, session, tool, command, callRef = null }) {
  if (!harness || !agent || !session || !tool || !command) return null;
  const body = {
    sessionKey: `${harness}:${agent}:${session}`,
    tool,
    command: String(command).trim().slice(0, MAX_COMMAND_LENGTH),
  };
  if (callRef) body.callRef = String(callRef);
  return body;
}

export async function postToolUse({
  baseUrl = process.env.WINCH_DISPATCH_URL ?? DEFAULT_DISPATCH_URL,
  token = process.env.WINCH_DISPATCH_TOKEN,
  body,
  logger = console,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  if (!body) return false;
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const res = await fetchImpl(`${String(baseUrl).replace(/\/+$/, "")}${TOOL_USE_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      logger?.warn?.(`winch: tool-use report ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    logger?.warn?.(`winch: tool-use report failed: ${err?.message ?? err}`);
    return false;
  }
}

// Fire-and-forget entry used by adapter hooks; returns the posted body.
export function reportGhInvocation({
  toolName,
  args,
  harness,
  agent = null,
  session = null,
  callRef = null,
  baseUrl = process.env.WINCH_DISPATCH_URL ?? DEFAULT_DISPATCH_URL,
  token = process.env.WINCH_DISPATCH_TOKEN,
  logger = console,
  fetchImpl = fetch,
}) {
  const found = detectGhInvocation(toolName, args);
  if (!found) return null;
  const body = toolUseBody({ harness, agent, session, tool: found.tool, command: found.command, callRef });
  if (!body) return null;
  void postToolUse({ baseUrl, token, body, logger, fetchImpl });
  return body;
}
