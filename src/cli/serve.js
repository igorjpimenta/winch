import { parseArgs } from "node:util";
import { startMcpServer } from "../mcp/stdio.js";
import { declaredFromEnv } from "../identity/index.js";
import { fail, loadConfig, makeLogger, runLongLivedServer } from "./runtime.js";

export async function runServe({ rest, openStore, plan }) {
  let values;
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        mcp: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        config: { type: "string" },
      },
    }));
  } catch {
    fail("usage: winch serve --mcp stdio|http [--port N] [--host H] [--config JSON|PATH]");
  }
  if (values.mcp !== undefined && values.mcp !== "stdio" && values.mcp !== "http") {
    fail(`winch: --mcp must be stdio or http, got ${JSON.stringify(values.mcp)}`);
  }
  if (values.mcp === undefined) {
    fail("usage: winch serve --mcp stdio|http [--port N] [--host H] [--config JSON|PATH]");
  }
  // localhost-only unless asked: streams and tool traffic carry raw
  // store rows, so they stay behind loopback or a bearer-checked proxy.
  const host = values.host ?? "127.0.0.1";
  const port = values.port ? Number(values.port) : undefined;
  if (port !== undefined && !(Number.isInteger(port) && port >= 1 && port <= 65535)) {
    fail(`winch: --port must be 1-65535, got ${JSON.stringify(values.port)}`);
  }
  const serverLogger = makeLogger();
  if (values.mcp === "stdio") {
    // Harness is env-only here by design: the spawner owns identity.
    let base;
    try {
      base = declaredFromEnv();
    } catch (err) {
      fail(String(err?.message ?? err));
    }
    const store = openStore(loadConfig(values));
    let server;
    try {
      server = await startMcpServer({ store, base, logger: serverLogger });
    } catch (err) {
      store.close();
      fail(String(err?.message ?? err));
    }
    try {
      runLongLivedServer({
        store,
        plan,
        logger: serverLogger,
        closeServer: () => server.close(),
        watchStdin: true,
      });
    } catch (err) {
      fail(String(err?.message ?? err));
    }
    return;
  }
  if (values.mcp === "http") {
    const store = openStore(loadConfig(values));
    let srv;
    try {
      const { startMcpHttpServer } = await import("../mcp/http.js");
      srv = await startMcpHttpServer({ store, port, host, logger: serverLogger });
    } catch (err) {
      store.close();
      fail(String(err?.message ?? err));
    }
    try {
      runLongLivedServer({
        store,
        plan,
        logger: serverLogger,
        closeServer: () => srv.close(),
      });
    } catch (err) {
      fail(String(err?.message ?? err));
    }
    return;
  }
  return;
}
