import { For, Show, createEffect } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { EmptyState } from "../atoms/EmptyState.tsx";
import { SelectRow } from "../atoms/SelectRow.tsx";
import { Spinner } from "../atoms/Spinner.tsx";
import { formatClock, statusColor, truncate } from "../../core/format.ts";
import { theme } from "../../core/theme.ts";
import { currentTabKey, tabStateFor } from "../../state/navigation.ts";

export function EventsView(props: any) {
  const rows = () => props.rows ?? [];
  const selected = () => props.selectedRow;
  const tab = () => props.tabState ?? tabStateFor(props.nav, "events", "main");
  const width = () => props.width ?? 100;
  let scrollRef: any;

  createEffect(() => {
    // Rows growing or follow toggling re-runs this effect; wheel-up pauses follow.
    const follow = Boolean(props.nav.events.follow);
    const count = rows().length;
    if (!follow || !scrollRef || count === 0) return;
    queueMicrotask(() => {
      try {
        scrollRef?.scrollTo(999999);
      } catch { /* layout pending */ }
    });
  });

  function chips() {
    const list = [];
    if (tab().kindFilter) list.push(`kind:${tab().kindFilter}`);
    if (tab().itemFilter) list.push(`item:${tab().itemFilter}`);
    if (tab().actorFilter) list.push(`actor:${tab().actorFilter}`);
    if (tab().filter) list.push(`text:${tab().filter}`);
    return list;
  }

  function toolbar() {
    const paused = () => Boolean(props.nav.events.paused);
    const buffered = () => (props.nav.events.buffered ?? []).length;
    const follow = () => Boolean(props.nav.events.follow);
    const filterText = () => (chips().length ? `filters: ${chips().join(" ")}` : "filters: none");
    return (
      <box flexDirection="row" justifyContent="space-between" width="100%" paddingX={1} backgroundColor={theme.panel} gap={1}>
        <text fg={theme.muted} flexShrink={1} wrapMode="none">
          <span fg={theme.accent}>p</span>{" pause  "}
          <span fg={theme.accent}>f</span>{" follow  "}
          <span fg={theme.accent}>/</span>{" filter  "}
          <span fg={theme.accent}>x</span>{" clear  "}
          <span fg={theme.accent}>Enter</span>{" detail"}
        </text>
        <text fg={theme.accentAlt} wrapMode="none">{truncate(filterText(), Math.max(16, width() - 46))}</text>
        <text fg={paused() ? theme.warn : follow() ? theme.ok : theme.muted} flexShrink={0}>
          {paused() ? `paused · ${buffered()} buffered` : follow() ? "following" : "follow off"}
        </text>
      </box>
    );
  }

  function feed() {
    if (!props.snapshots.eventsFeed && !props.loading) {
      return <EmptyState title={props.error ? `events failed to load: ${props.error}` : "No events snapshot"} hint="Ctrl+R retries the fetch." tone={props.error ? "danger" : "muted"} />;
    }
    if (!rows().length) {
      const filtered = chips().length > 0;
      return (
        <EmptyState
          title={filtered ? "No events match the filters" : "No events yet"}
          hint={filtered ? "Press x to clear filters or / to edit them." : "Waiting for activity; new item events stream in live."}
        />
      );
    }
    return (
      <scrollbox
        ref={(el: any) => { scrollRef = el; }}
        flexGrow={1}
        width="100%"
        scrollY={true}
        scrollX={false}
        onMouseScroll={() => props.onFollowChange?.(false)}
      >
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            const transition = () => `${row.fromStatus ?? "—"} → ${row.toStatus ?? "—"}`;
            const context = () => [row.actor ? `@${row.actor}` : "", row.note ?? ""].filter(Boolean).join("  ");
            return (
              <SelectRow
                id={`event-row-${row.key}`}
                selected={isSelected()}
                activeFocus={true}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={theme.dim}>{`${String(row.id).padStart(4)}`}</text>
                  <text fg={theme.muted}>{formatClock(row.at)}</text>
                  <text fg={statusColor(row.toStatus)}>{truncate(row.kind ?? "event", 18)}</text>
                  <text fg={theme.accent}>{row.itemId ?? "—"}</text>
                  <text fg={theme.text} attributes={isSelected() ? TextAttributes.BOLD : undefined} flexShrink={1}>
                    {truncate(row.itemTitle ?? row.task?.title ?? "", Math.max(10, width() - 64))}
                  </text>
                </box>
                <box flexDirection="row" gap={1} paddingLeft={5} width="100%">
                  <text fg={theme.muted}>{transition()}</text>
                  <text fg={theme.dim} flexShrink={1}>{truncate(context(), Math.max(10, width() - 32))}</text>
                </box>
              </SelectRow>
            );
          }}
        </For>
      </scrollbox>
    );
  }

  return (
    <box flexDirection="column" flexGrow={1} width="100%">
      {toolbar()}
      <Show when={props.loading}><box paddingX={1}><Spinner label="refreshing events…" /></box></Show>
      <Show when={props.error}><box paddingX={1}><text fg={theme.danger}>{`fetch error: ${props.error} · Ctrl+R retry`}</text></box></Show>
      <box flexDirection="column" flexGrow={1} width="100%" border borderStyle="single" borderColor={theme.border} backgroundColor={theme.panel} paddingX={1} overflow="hidden">
        {feed()}
        <text fg={theme.dim} paddingLeft={1}>
          {props.nav.events.follow ? "newest at bottom · follow tail · scroll up pauses follow" : "newest at bottom · follow paused · f follows tail"}
        </text>
      </box>
    </box>
  );
}
