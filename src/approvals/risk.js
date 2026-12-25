// Deterministic risk classes for ask-gated tool calls. Capability verb
// contracts declare `risk` beside their args schema; direct destructive tools
// live in DIRECT_RISK. An unknown or unannotated capability verb fails safe to
// human review instead of being assumed reversible.

const CAPABILITY_VERB_TOOLS = new Set([
  "backlog_capability_read",
  "backlog_capability_bind",
  "backlog_capability_prepare",
  "backlog_capability_admin",
]);

const DIRECT_RISK = Object.freeze({
  backlog_drop: Object.freeze({ humanReview: true, flags: ["drop"] }),
});

function objectArg(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function capabilityVerb(args) {
  const a = objectArg(args);
  const rawCapability = typeof a.capability === "string" ? a.capability : a.name;
  return {
    capability: typeof rawCapability === "string" ? rawCapability.trim() : "",
    verb: typeof a.verb === "string" ? a.verb.trim() : "",
    verbArgs: objectArg(a.args),
  };
}

function reversible() {
  return { level: "reversible", flags: [], requiresHuman: false };
}

function unclassified() {
  return { level: "destructive", flags: ["unclassified"], requiresHuman: true };
}

function conditionMatches(condition, verbArgs) {
  if (!condition || typeof condition !== "object" || typeof condition.arg !== "string") return false;
  return verbArgs[condition.arg] === condition.equals;
}

function classifySpec(spec, verbArgs) {
  if (!spec || typeof spec !== "object" || typeof spec.humanReview !== "boolean") return null;
  if (!spec.humanReview) return reversible();
  if (spec.when && !conditionMatches(spec.when, verbArgs)) return reversible();
  if (spec.unless && conditionMatches(spec.unless, verbArgs)) return reversible();
  const flags = Array.isArray(spec.flags) ? [...spec.flags] : [];
  for (const arg of Array.isArray(spec.flagArgs) ? spec.flagArgs : []) {
    if (verbArgs[arg] === true) flags.push(arg);
  }
  return { level: "destructive", flags, requiresHuman: true };
}

export function classifyApprovalRisk({ toolName, args, capabilities = null } = {}) {
  const tool = typeof toolName === "string" ? toolName.trim() : "";
  const a = objectArg(args);

  const direct = DIRECT_RISK[tool];
  if (direct) return classifySpec(direct, a);

  if (CAPABILITY_VERB_TOOLS.has(tool)) {
    const { capability, verb, verbArgs } = capabilityVerb(a);
    if (!capability || !verb) return unclassified();
    const verbMeta = capabilities?.[capability]?.meta?.verbs?.[verb] ?? null;
    if (!verbMeta) return unclassified();
    return classifySpec(verbMeta.risk, verbArgs) ?? unclassified();
  }

  return reversible();
}
