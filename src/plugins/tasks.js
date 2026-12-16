// tasks.js — long-lived plugin server-task lifecycle. Started only by server
// commands after the transport is listening; stopped before the store closes.

export function startServerTasks({ plan, store, logger }) {
  const controller = new AbortController();
  const handles = [];
  const names = [];
  try {
    for (const [name, start] of plan?.serverTasks ?? []) {
      const handle = start({ store, logger, signal: controller.signal });
      handles.push(handle);
      names.push(name);
    }
  } catch (err) {
    controller.abort();
    for (const handle of handles.reverse()) {
      try { void handle?.stop?.(); } catch {}
    }
    throw err;
  }
  let stopped = false;
  return {
    names,
    async stop() {
      if (stopped) return;
      stopped = true;
      controller.abort();
      for (const handle of handles.reverse()) {
        try {
          if (handle && typeof handle.stop === "function") await handle.stop();
        } catch (err) {
          logger?.warn?.(`winch: plugin server task stop failed: ${err?.message ?? err}`);
        }
      }
    },
  };
}
