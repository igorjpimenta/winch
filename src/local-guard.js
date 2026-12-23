import net from "node:net";

// DNS rebinding: reject non-local Host/Origin before auth so a page served
// from an attacker domain cannot drive a loopback server. IP literals and the
// bound host stay allowed so an explicit LAN bind still works.
export function headerHostname(raw) {
  if (typeof raw !== "string" || !/^[A-Za-z0-9.\-:[\]]+$/.test(raw)) return null;
  try {
    return new URL(`http://${raw}`).hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  } catch {
    return null;
  }
}

// Exact hostnames from WINCH_ALLOWED_HOSTS; ports and trailing dots normalise
// away. Empty unless set, so the allowlist only widens the guard on request.
export function allowedHostnames(raw) {
  const hosts = new Set();
  for (const entry of String(raw ?? "").split(",")) {
    const host = headerHostname(entry.trim());
    if (host) hosts.add(host);
  }
  return hosts;
}

export function localHostname(hostname, boundHost, { anyIp = true, allowedHosts } = {}) {
  if (!hostname) return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
  if (hostname === "127.0.0.1" || hostname === "::1") return true;
  if (allowedHosts?.has(hostname)) return true;
  if (anyIp && net.isIP(hostname)) return true;
  const bound = String(boundHost ?? "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return bound !== "" && bound !== "0.0.0.0" && bound !== "::" && hostname === bound;
}

export function localRequest(req, boundHost, allowedHosts) {
  const host = headerHostname(req.headers.host);
  if (!localHostname(host, boundHost, { allowedHosts })) return false;
  const origin = req.headers.origin;
  if (origin === undefined || origin === "") return true;
  if (typeof origin !== "string" || origin === "null") return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return localHostname(
      url.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, ""),
      boundHost,
      { anyIp: false, allowedHosts },
    );
  } catch {
    return false;
  }
}
