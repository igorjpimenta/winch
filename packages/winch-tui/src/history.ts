export interface HistorySnapshot {
  view: string;
  subTab?: string | null;
  selectionKey?: string | null;
  selectionIndex?: number;
  filters?: Record<string, unknown>;
  scroll?: number;
  [key: string]: unknown;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function cloneSnapshot(snapshot: HistorySnapshot): HistorySnapshot {
  return JSON.parse(JSON.stringify(snapshot));
}

export function createHistory(initialSnapshot: HistorySnapshot, opts: { cap?: number } = {}) {
  const cap = Math.max(1, opts.cap ?? 50);
  let entries: HistorySnapshot[] = [cloneSnapshot(initialSnapshot)];
  let index = 0;

  function sync(snapshot: HistorySnapshot) {
    entries[index] = cloneSnapshot(snapshot);
  }

  function push(snapshot: HistorySnapshot) {
    const next = cloneSnapshot(snapshot);
    if (stableStringify(next) === stableStringify(entries[index])) return false;
    entries = entries.slice(0, index + 1);
    entries.push(next);
    if (entries.length > cap) entries = entries.slice(entries.length - cap);
    index = entries.length - 1;
    return true;
  }

  function back(): HistorySnapshot | null {
    if (index <= 0) return null;
    index -= 1;
    return cloneSnapshot(entries[index]);
  }

  function forward(): HistorySnapshot | null {
    if (index >= entries.length - 1) return null;
    index += 1;
    return cloneSnapshot(entries[index]);
  }

  function peekBack(): HistorySnapshot | null {
    return index > 0 ? cloneSnapshot(entries[index - 1]) : null;
  }

  function peekForward(): HistorySnapshot | null {
    return index < entries.length - 1 ? cloneSnapshot(entries[index + 1]) : null;
  }

  return {
    sync,
    push,
    back,
    forward,
    peekBack,
    peekForward,
    canBack: () => index > 0,
    canForward: () => index < entries.length - 1,
    current: () => cloneSnapshot(entries[index]),
    entries: () => entries.map(cloneSnapshot),
    index: () => index,
    size: () => entries.length,
    cap,
  };
}

export type History = ReturnType<typeof createHistory>;

export function reconcileRestoredSelection(keys: string[], snapshot: Pick<HistorySnapshot, "selectionKey" | "selectionIndex">) {
  if (!keys.length) return { key: null, index: -1, vanished: Boolean(snapshot.selectionKey) };
  if (snapshot.selectionKey != null && keys.includes(snapshot.selectionKey)) {
    return { key: snapshot.selectionKey, index: keys.indexOf(snapshot.selectionKey), vanished: false };
  }
  if (snapshot.selectionKey == null) {
    const idx = Math.min(Math.max(0, Number(snapshot.selectionIndex) || 0), keys.length - 1);
    return { key: keys[idx], index: idx, vanished: false };
  }
  const raw = Number.isInteger(snapshot.selectionIndex) ? Number(snapshot.selectionIndex) : 0;
  const idx = Math.min(Math.max(0, raw), keys.length - 1);
  return { key: keys[idx], index: idx, vanished: true };
}
