// http.js — JSON response, auth guard, and bounded JSON body parsing shared by
// the dispatch server's route modules.

export function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createUnauthorized(authToken) {
  return (req) => {
    if (!authToken) return false;
    const auth = req.headers?.authorization ?? "";
    return auth !== `Bearer ${authToken}`;
  };
}

export async function readJson(req, res) {
  let size = 0;
  let raw = "";
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) {
      sendJson(res, 413, { error: "body too large" });
      return undefined;
    }
    raw += chunk;
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    sendJson(res, 400, { error: "invalid json body" });
    return undefined;
  }
}
