// _fetch_stub.mjs — scripted network stub loaded into real CLI/server
// processes with `--import`; only fetch is replaced, everything else runs.

import fs from "node:fs";

const scriptPath = process.env.WINCH_E2E_FETCH_SCRIPT;
if (scriptPath) {
  const logPath = process.env.WINCH_E2E_FETCH_LOG;
  const rules = JSON.parse(fs.readFileSync(scriptPath, "utf8"));
  const counts = new Map();

  function headersObject(input) {
    const out = {};
    if (!input || typeof input !== "object") return out;
    if (typeof input.forEach === "function") {
      input.forEach((value, key) => { out[String(key).toLowerCase()] = String(value); });
      return out;
    }
    for (const [key, value] of Object.entries(input)) out[key.toLowerCase()] = String(value);
    return out;
  }

  function bodyMatches(parsed, expected) {
    if (!expected) return true;
    if (!parsed || typeof parsed !== "object") return false;
    for (const [key, value] of Object.entries(expected)) {
      if (JSON.stringify(parsed[key]) !== JSON.stringify(value)) return false;
    }
    return true;
  }

  function buildResponse(rule, parsedBody) {
    const status = Number.isInteger(rule.status) ? rule.status : 200;
    let body = rule.body ?? null;
    const staticHead = body?.head && typeof body.head === "object" ? body.head : null;
    const staticBase = body?.base && typeof body.base === "object" ? body.base : null;
    if (rule.echoRequest && body && typeof body === "object" && parsedBody && typeof parsedBody === "object") {
      body = { ...body, ...parsedBody };
      if (staticHead) body.head = staticHead;
      else if (typeof parsedBody.head === "string") body.head = { ref: parsedBody.head };
      if (staticBase) body.base = staticBase;
      else if (typeof parsedBody.base === "string") body.base = { ref: parsedBody.base };
    }
    const text = typeof body === "string" ? body : (body === null ? "" : JSON.stringify(body));
    return new Response(text, {
      status,
      headers: { "content-type": "application/json", ...(rule.headers ?? {}) },
    });
  }

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = String(init.method ?? "GET").toUpperCase();
    const rawBody = typeof init.body === "string" ? init.body : null;
    let parsedBody = null;
    if (rawBody) {
      try { parsedBody = JSON.parse(rawBody); } catch {}
    }
    if (logPath) {
      fs.appendFileSync(logPath, JSON.stringify({
        method,
        url,
        headers: headersObject(init.headers),
        body: parsedBody ?? rawBody,
      }) + "\n");
    }
    for (const [index, rule] of rules.entries()) {
      if (rule.method && String(rule.method).toUpperCase() !== method) continue;
      if (rule.url && rule.url !== url) continue;
      if (rule.urlStartsWith && !url.startsWith(rule.urlStartsWith)) continue;
      if (rule.bodyMatches && !bodyMatches(parsedBody, rule.bodyMatches)) continue;
      if (Array.isArray(rule.sequence)) {
        const count = counts.get(index) ?? 0;
        counts.set(index, count + 1);
        const picked = rule.sequence[Math.min(count, rule.sequence.length - 1)];
        return buildResponse(picked, parsedBody);
      }
      return buildResponse(rule, parsedBody);
    }
    throw new Error(`winch e2e fetch stub: no rule for ${method} ${url}`);
  };
}
