export interface FeedState {
  rows: any[];
  buffered: any[];
  paused: boolean;
  follow: boolean;
  unseen: boolean;
}

export function mergeEventRows(rows: any[], incoming: any[], maxRows = 1000) {
  const byId = new Map<number, any>();
  for (const ev of rows ?? []) {
    if (ev && Number.isFinite(Number(ev.id))) byId.set(Number(ev.id), ev);
  }
  for (const ev of incoming ?? []) {
    if (ev && Number.isFinite(Number(ev.id))) byId.set(Number(ev.id), ev);
  }
  const merged = Array.from(byId.values()).sort((a, b) => Number(a.id) - Number(b.id));
  return merged.length > maxRows ? merged.slice(merged.length - maxRows) : merged;
}

export function orderBufferedEvents(buffered: any[]) {
  return [...(buffered ?? [])].filter((ev) => ev && Number.isFinite(Number(ev.id))).sort((a, b) => Number(a.id) - Number(b.id));
}

export function ingestEvent(rows: any[], envelope: any, opts: { paused: boolean; maxRows?: number } = { paused: false }) {
  const incoming = envelope ? [envelope] : [];
  if (opts.paused) return { rows, buffered: envelope ?? null, applied: false };
  return { rows: mergeEventRows(rows, incoming, opts.maxRows ?? 1000), buffered: null, applied: Boolean(envelope) };
}

export function resumeEvents(rows: any[], buffered: any[], maxRows = 1000) {
  const ordered = orderBufferedEvents(buffered);
  const present = new Set((rows ?? []).map((ev) => Number(ev?.id)));
  const applied = ordered.filter((ev) => !present.has(Number(ev.id)));
  return { rows: mergeEventRows(rows, ordered, maxRows), applied };
}

export function activeEventFilterChips(tabState: Record<string, any> | null | undefined) {
  const chips: Array<{ field: string; label: string; value: string }> = [];
  if (!tabState) return chips;
  if (tabState.kindFilter) chips.push({ field: "kindFilter", label: "kind", value: String(tabState.kindFilter) });
  if (tabState.itemFilter) chips.push({ field: "itemFilter", label: "item", value: String(tabState.itemFilter) });
  if (tabState.actorFilter) chips.push({ field: "actorFilter", label: "actor", value: String(tabState.actorFilter) });
  if (tabState.filter) chips.push({ field: "filter", label: "text", value: String(tabState.filter) });
  return chips;
}

export function feedSinceForWindow(cursor: number, window = 200) {
  const base = Number.isFinite(Number(cursor)) ? Number(cursor) : 0;
  return Math.max(0, base - Math.max(0, window));
}
