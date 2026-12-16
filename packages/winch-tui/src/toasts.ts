export type ToastKind = "success" | "info" | "warning";

export interface ToastInput {
  kind?: ToastKind;
  message: string;
  title?: string;
  durationMs?: number;
  signature?: string;
}

export interface ToastItem {
  id: number;
  kind: ToastKind;
  title?: string;
  message: string;
  signature: string;
  count: number;
  durationMs: number;
  expiresAt: number;
}

export const TOAST_DURATIONS: Record<ToastKind, number> = {
  info: 4000,
  success: 4000,
  warning: 6000,
};

export function createToastQueue(opts: { now?: () => number; maxVisible?: number } = {}) {
  const now = opts.now ?? (() => Date.now());
  const maxVisible = opts.maxVisible ?? 3;
  let seq = 0;
  let visible: ToastItem[] = [];
  let pending: ToastItem[] = [];

  function snapshot() {
    return { visible: visible.map((t) => ({ ...t })), pending: pending.map((t) => ({ ...t })) };
  }

  function push(input: ToastInput) {
    const kind = input.kind ?? "info";
    const durationMs = input.durationMs ?? TOAST_DURATIONS[kind] ?? 4000;
    const signature = input.signature ?? `${kind}:${input.title ?? ""}:${input.message}`;
    const existing = [...visible, ...pending].find((t) => t.signature === signature);
    if (existing) {
      existing.count += 1;
      existing.expiresAt = now() + durationMs;
      if (input.message) existing.message = input.message;
      if (input.kind) existing.kind = input.kind;
      if (visible.includes(existing)) {
        visible = visible.filter((t) => t !== existing);
        visible.push(existing);
      }
      return existing;
    }
    const item: ToastItem = {
      id: ++seq,
      kind,
      title: input.title,
      message: input.message,
      signature,
      count: 1,
      durationMs,
      expiresAt: now() + durationMs,
    };
    if (visible.length < maxVisible) visible.push(item);
    else pending.push(item);
    return item;
  }

  function dismiss(id?: number) {
    if (id === undefined) {
      const removed = visible.shift();
      promote();
      return removed ?? null;
    }
    const idx = visible.findIndex((t) => t.id === id);
    if (idx >= 0) {
      const [removed] = visible.splice(idx, 1);
      promote();
      return removed;
    }
    const pidx = pending.findIndex((t) => t.id === id);
    if (pidx >= 0) {
      const [removed] = pending.splice(pidx, 1);
      return removed;
    }
    return null;
  }

  function promote() {
    while (visible.length < maxVisible && pending.length > 0) {
      const next = pending.shift()!;
      visible.push(next);
    }
  }

  function tick(at = now()) {
    const expired = visible.filter((t) => t.expiresAt <= at);
    if (!expired.length) return [];
    visible = visible.filter((t) => t.expiresAt > at);
    promote();
    return expired;
  }

  function clear() {
    const all = [...visible, ...pending];
    visible = [];
    pending = [];
    return all;
  }

  function nextExpiry() {
    const all = [...visible, ...pending];
    if (!all.length) return null;
    return Math.min(...all.map((t) => t.expiresAt));
  }

  return {
    push,
    dismiss,
    tick,
    clear,
    snapshot,
    nextExpiry,
    now,
    formatToast(item: ToastItem) {
      return item.count > 1 ? `${item.message} ×${item.count}` : item.message;
    },
  };
}

export type ToastQueue = ReturnType<typeof createToastQueue>;
