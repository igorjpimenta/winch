import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { ContextStrip } from "../molecules/ContextStrip.tsx";
import { ScrollList } from "../atoms/ScrollList.tsx";
import { MasterDetail } from "../templates/MasterDetail.tsx";
import { DetailHeader } from "../atoms/DetailHeader.tsx";
import { DetailLine } from "../atoms/DetailLine.tsx";
import { DetailScroll } from "../atoms/DetailScroll.tsx";
import { EmptyState } from "../atoms/EmptyState.tsx";
import { SelectRow } from "../atoms/SelectRow.tsx";
import { Spinner } from "../atoms/Spinner.tsx";
import { DetailSection } from "../molecules/DetailSection.tsx";
import { formatAge, formatPair, statusColor, statusGlyph, truncate } from "../format.ts";
import { theme, glyphs } from "../theme.ts";

const KIND_LABEL = { epic: "EPIC", story: "STORY", task: "TASK" };

export function BacklogView(props: any) {
  const rows = () => props.rows ?? [];
  const selected = () => props.selectedRow;
  const tab = () => props.tabState;
  const width = () => props.width ?? 100;
  const listWidth = () => Math.max(28, Math.floor(width() * (props.wide ? 0.46 : 1)) - 6);
  const detailAccent = () => (selected()?.status === "blocked" && selected()?.kind === "task" ? theme.hitl : theme.accentAlt);

  function toolbar() {
    const filters = [];
    if (tab().filter) filters.push(`text:${tab().filter}`);
    if (tab().epicId) filters.push(`epic:${tab().epicId}`);
    if (tab().statusFilter && tab().statusFilter !== "all") filters.push(`status:${tab().statusFilter}`);
    if (tab().showTerminal) filters.push("terminal:shown");
    return (
      <ContextStrip
        label="BACKLOG TREE"
        caption={props.wide ? "whole delivery graph · dependencies · gates · resume with g" : undefined}
        rightText={filters.join(" · ") || "epic: all · status: all · terminal hidden"}
        rightColor={filters.length ? theme.accentAlt : theme.dim}
      />
    );
  }

  function list() {
    if (!props.snapshots.backlog && !props.loading) {
      return <EmptyState title={props.error ? `backlog failed to load: ${props.error}` : "No backlog snapshot"} hint="Ctrl+R retries the fetch." tone={props.error ? "danger" : "muted"} />;
    }
    if (!rows().length) {
      const filtered = Boolean(tab().filter || tab().statusFilter !== "all" || tab().epicId);
      return (
        <EmptyState
          title={filtered ? "No backlog items match the filters" : "No epics yet"}
          hint={filtered ? "Press x to clear filters or e to change the epic filter." : "Create an epic from the CLI or planner; it will appear here."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `backlog-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            const indent = () => "  ".repeat(row.depth ?? 0);
            const fold = () => (row.hasChildren ? (row.folded ? glyphs.folded : glyphs.expanded) : " ");
            const right = () => {
              const parts = [`P${row.priority ?? "—"}`];
              if (row.assigneeAgent) parts.push(formatPair(row.assigneeHarness, row.assigneeAgent));
              if (row.attemptCount) parts.push(`att ${row.attemptCount}`);
              if (row.gateType) parts.push(`gate:${row.gateType}`);
              else if (row.waitKind) parts.push(`wait:${row.waitKind}`);
              return truncate(parts.join(" · "), Math.max(12, Math.floor(listWidth() / 3)));
            };
            const kindLabel = () => KIND_LABEL[row.kind] ?? String(row.kind ?? "").toUpperCase();
            const titleBudget = () => Math.max(
              10,
              listWidth() - (indent().length + 1 + 1 + kindLabel().length + String(row.id).length + right().length + 6),
            );
            return (
              <SelectRow
                id={`backlog-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={row.status === "blocked" ? theme.hitl : theme.accentAlt}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={row.hasChildren ? theme.accentAlt : theme.dim}>{indent() + fold()}</text>
                  <text fg={statusColor(row.status)}>{statusGlyph(row.status)}</text>
                  <text fg={theme.accentAlt} flexShrink={0}>{kindLabel()}</text>
                  <text fg={theme.accent} attributes={TextAttributes.BOLD} flexShrink={0}>{row.id}</text>
                  <text fg={isSelected() ? theme.textStrong : theme.text} attributes={isSelected() ? TextAttributes.BOLD : undefined} flexShrink={1}>
                    {truncate(row.title, titleBudget())}
                  </text>
                  <box flexGrow={1} />
                  <text fg={theme.muted} flexShrink={0}>{right()}</text>
                </box>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function refFor(dep: any, row: any) {
    return {
      id: dep.id,
      kind: dep.kind ?? "task",
      title: dep.title ?? "",
      status: dep.status ?? null,
      epicId: row.epicId ?? null,
      storyId: row.storyId ?? null,
      parentId: row.parentId ?? null,
      terminal: ["done", "cancelled"].includes(dep.status),
    };
  }

  function detail() {
    const row = selected();
    if (!row) return <EmptyState title="Select an item" hint="Use j/k and fold with h/l; palette jumps expand ancestors." />;
    const raw = row.raw ?? {};
    const deps = raw.deps ?? { outgoing: [], incoming: [] };
    const live = raw.claimedAt
      ? `claim ${formatPair(row.assigneeHarness, row.assigneeAgent)} · lease ${raw.leaseSeconds ?? "—"}s · expires ${raw.claimExpiresAt ? formatAge(raw.claimExpiresAt, props.now) : "—"}`
      : "no live claim";
    const blockedGate = row.kind === "task" && row.status === "blocked";
    return (
      <DetailScroll>
        <DetailHeader
          kicker={`${String(raw.kind ?? row.kind).toUpperCase()} ${row.id}`}
          title={row.title}
          right={`${statusGlyph(row.status)} ${row.status}`}
          rightColor={statusColor(row.status)}
          accent={detailAccent()}
        />
        <Show when={blockedGate}>
          <box
            flexDirection="row"
            gap={1}
            marginTop={1}
            paddingX={1}
            border
            borderStyle="rounded"
            borderColor={theme.hitl}
            backgroundColor={theme.hitlSoft}
            width="100%"
          >
            <text fg={theme.hitl} attributes={TextAttributes.BOLD}>{`${glyphs.brand} BLOCKED GATE`}</text>
            <text fg={theme.text} flexShrink={1}>
              release is parked — <span style={{ fg: theme.hitl, bold: true }}>g</span> resumes it
            </text>
          </box>
        </Show>
        <DetailLine label="state" color={statusColor(row.status)}>
          {`${row.status} · priority P${raw.priority ?? "—"}${raw.size ? ` · size ${raw.size}` : ""}${raw.ownerTeam ? ` · team ${raw.ownerTeam}` : ""}${raw.executionKind ? ` · exec ${raw.executionKind}` : ""}`}
        </DetailLine>
        <DetailLine label="assignee">{formatPair(raw.assigneeHarness, raw.assigneeAgent)}</DetailLine>
        <DetailLine label="caps">{raw.capabilities?.length ? raw.capabilities.map((c: string) => `[${c}]`).join(" ") : "—"}</DetailLine>
        <DetailLine label="gate">{`${raw.gateType ?? "—"}${raw.waitKind ? ` · wait ${raw.waitKind}` : ""}${raw.blockedAt ? ` · blocked ${formatAge(raw.blockedAt, props.now)}` : ""}`}</DetailLine>
        <DetailLine label="claim">{live}</DetailLine>
        <Show when={raw.resultSummary}>
          <DetailLine label="result">{raw.resultSummary}</DetailLine>
        </Show>
        <Show when={raw.description}>
          <DetailSection title="DESCRIPTION">
            <text fg={theme.text} wrapMode="word">{raw.description}</text>
          </DetailSection>
        </Show>
        <Show when={raw.acceptance}>
          <DetailSection title="ACCEPTANCE">
            <text fg={theme.text} wrapMode="word">{raw.acceptance}</text>
          </DetailSection>
        </Show>
        <DetailSection title="DEPENDENCIES (outgoing prerequisites)" empty="No prerequisites">
          <For each={deps.outgoing ?? []}>
            {(dep: any) => (
              <box flexDirection="row" gap={1} onMouseUp={() => props.onJumpItem?.(refFor(dep, row))}>
                <text fg={dep.resolved ? theme.ok : theme.warn}>{dep.resolved ? "✓" : "○"}</text>
                <text fg={theme.accent}>{dep.id}</text>
                <text fg={theme.text}>{dep.title ?? ""}</text>
                <text fg={statusColor(dep.status)}>{dep.status ?? ""}</text>
              </box>
            )}
          </For>
        </DetailSection>
        <DetailSection title="DEPENDENTS (incoming)" empty="No dependents">
          <For each={deps.incoming ?? []}>
            {(dep: any) => (
              <box flexDirection="row" gap={1} onMouseUp={() => props.onJumpItem?.(refFor(dep, row))}>
                <text fg={theme.accent}>{dep.id}</text>
                <text fg={theme.text}>{dep.title ?? ""}</text>
                <text fg={statusColor(dep.status)}>{dep.status ?? ""}</text>
              </box>
            )}
          </For>
        </DetailSection>
        <DetailSection title="ARTIFACTS" empty="No artifacts">
          <For each={raw.artifacts ?? []}>
            {(a: any) => (
              <box flexDirection="row" gap={1}>
                <text fg={theme.accent}>{a.label ?? a.uri ?? a.id}</text>
                <text fg={theme.muted}>{a.kind ?? "file"}</text>
              </box>
            )}
          </For>
        </DetailSection>
        <DetailSection title={`RECENT EVENTS (${(raw.recentEvents ?? []).length})`} empty="No recent events">
          <For each={raw.recentEvents ?? []}>
            {(ev: any) => (
              <box flexDirection="row" gap={1}>
                <text fg={theme.muted}>{`#${ev.id}`}</text>
                <text fg={theme.accent}>{ev.kind}</text>
                <text fg={theme.muted}>{ev.fromStatus ?? "—"} → {ev.toStatus}</text>
                <text fg={theme.dim}>{ev.actor ? `@${ev.actor}` : ""}</text>
                <text fg={theme.text}>{ev.note ?? ""}</text>
              </box>
            )}
          </For>
        </DetailSection>
        <Show when={props.overlay}>
          <text fg={theme.muted} marginTop={1}>Esc back to list · selection stays intact</text>
        </Show>
      </DetailScroll>
    );
  }

  return (
    <box flexDirection="column" flexGrow={1} width="100%">
      {toolbar()}
      <Show when={props.loading}>
        <box paddingX={1}><Spinner label="refreshing backlog…" /></box>
      </Show>
      <Show when={props.error}>
        <box paddingX={1}><text fg={theme.danger}>{`fetch error: ${props.error} · Ctrl+R retry`}</text></box>
      </Show>
      <MasterDetail
        wide={Boolean(props.wide)}
        overlay={Boolean(props.overlay)}
        focus={props.focus}
        listTitle="BACKLOG TREE"
        listMeta={`${rows().length} rows`}
        detailTitle="ITEM DETAIL"
        detailMeta={selected()?.id ?? "no selection"}
        listAccent={theme.accentAlt}
        detailAccent={detailAccent()}
        renderList={list}
        renderDetail={detail}
      />
    </box>
  );
}
