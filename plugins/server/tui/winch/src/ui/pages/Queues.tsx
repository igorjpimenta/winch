import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { SubTabs } from "../molecules/SubTabs.tsx";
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
import { KbdLine } from "../molecules/KbdLine.tsx";
import { actionDescriptors, subtabListFor } from "../../state/viewModel.ts";
import { formatAge, formatList, formatPair, statusColor, statusGlyph, truncate } from "../format.ts";
import { theme, glyphs } from "../theme.ts";

export function QueuesView(props: any) {
  const subTab = () => props.nav.subTabs.queues;
  const tabs = () => subtabListFor("queues", props.snapshots, props.nav);
  const rows = () => props.rows ?? [];
  const selected = () => props.selectedRow;
  const now = () => props.now ?? Date.now();
  const listWidth = () => Math.max(28, Math.floor((props.width ?? 100) * (props.wide ? 0.46 : 1)) - 6);
  const accent = () => (subTab() === "hitl" ? theme.hitl : theme.accent);
  const oldestWaiting = () => {
    const times = rows()
      .map((row: any) => Number(row.blockedAt ?? row.updatedAt ?? row.createdAt))
      .filter((value: number) => Number.isFinite(value));
    return times.length ? formatAge(Math.min(...times), now()) : null;
  };

  function contextStrip() {
    if (subTab() === "hitl") {
      const waiting = rows().length;
      const oldest = oldestWaiting();
      return (
        <ContextStrip
          tone="hitl"
          label="HUMAN DECISION"
          caption={props.wide ? "work parked on a person · r resolve, g resume" : undefined}
          metrics={[{ label: "waiting", value: String(waiting), color: theme.hitl }]}
          rightText={oldest ? `oldest ${oldest}` : "queue clear"}
          rightColor={oldest ? theme.accentWarm : theme.ok}
        />
      );
    }
    const assigned = rows().filter((row: any) => row.assigneeAgent || row.assigneeHarness).length;
    return (
      <ContextStrip
        tone="ready"
        glyph={glyphs.circle}
        label="READY QUEUE"
        caption={props.wide ? "work an agent can claim" : undefined}
        metrics={[
          { label: "ready", value: String(rows().length), color: theme.accent },
          { label: "assigned", value: String(assigned), color: theme.muted },
        ]}
      />
    );
  }

  function list() {
    if (!props.snapshots.queues && !props.loading) {
      return (
        <EmptyState
          title={props.error ? `queues failed to load: ${props.error}` : "No queues snapshot"}
          hint={props.error ? "Press Ctrl+R or palette Do › Reconnect stream to retry." : "Waiting for the daemon snapshot."}
          tone={props.error ? "danger" : "muted"}
        />
      );
    }
    if (!rows().length) {
      if (subTab() === "hitl") {
        return (
          <EmptyState
            title="Nothing is waiting on a human decision"
            hint="No HITL children are parked. Press ] to switch to Queues › Ready."
          />
        );
      }
      return (
        <EmptyState
          title={props.tabState.filter || props.tabState.statusFilter !== "all" ? "No Ready tasks match the filter" : "No Ready tasks"}
          hint={props.tabState.filter || props.tabState.statusFilter !== "all" ? "Press x to clear filters." : "Backlog work can be moved to Ready by agents; refresh with SSE."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `queue-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            const age = () => formatAge(subTab() === "hitl" ? (row.blockedAt ?? row.updatedAt ?? row.createdAt) : (row.updatedAt ?? row.createdAt), now());
            const pair = () => formatPair(row.assigneeHarness, row.assigneeAgent);
            return (
              <SelectRow
                id={`queue-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={accent()}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <Show
                  when={subTab() === "hitl"}
                  fallback={
                    <>
                      <box flexDirection="row" gap={1} width="100%">
                        <text fg={theme.dim}>{`#${row.rank ?? "—"}`}</text>
                        <text fg={theme.accent} attributes={TextAttributes.BOLD}>{row.id}</text>
                        <text fg={isSelected() ? theme.textStrong : theme.text} attributes={isSelected() ? TextAttributes.BOLD : undefined} flexShrink={1}>
                          {truncate(row.title, Math.max(12, listWidth() - 34))}
                        </text>
                        <box flexGrow={1} />
                        <text fg={statusColor(row.status)}>{`${statusGlyph(row.status)} ${row.status} · P${row.priority ?? "—"}`}</text>
                      </box>
                      <box flexDirection="row" gap={1} width="100%">
                        <text fg={theme.muted}>{truncate(`${pair()} · ${formatList(row.capabilities)} · ${row.storyTitle ?? ""}${row.epicTitle ? ` / ${row.epicTitle}` : ""}`, listWidth())}</text>
                      </box>
                    </>
                  }
                >
                  <box flexDirection="row" gap={1} width="100%">
                    <text fg={theme.hitl} attributes={TextAttributes.BOLD}>{row.id}</text>
                    <text fg={isSelected() ? theme.textStrong : theme.text} attributes={isSelected() ? TextAttributes.BOLD : undefined} flexShrink={1}>
                      {truncate(row.title, Math.max(12, listWidth() - 30))}
                    </text>
                    <box flexGrow={1} />
                    <text fg={statusColor(row.status)}>{`${statusGlyph(row.status)} ${row.status} · ${age()}`}</text>
                  </box>
                  <text fg={theme.muted}>
                    {truncate(
                      `${row.gateType ?? "hitl"}${row.waitKind ? ` · ${row.waitKind}` : ""} · parent ${row.parents?.map((p: any) => `${p.id} ${p.title}`).join(", ") || "—"}`,
                      listWidth(),
                    )}
                  </text>
                  <text fg={theme.dim}>
                    {truncate(
                      `artifacts ${row.artifacts?.length ?? 0} · ${row.artifacts?.map((a: any) => a.label ?? a.uri ?? a.kind).join(", ") || "none"}`,
                      listWidth(),
                    )}
                  </text>
                </Show>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function detail() {
    const row = selected();
    if (!row) {
      return <EmptyState title={subTab() === "hitl" ? "Select a HITL child" : "Select a Ready task"} hint="j/k moves selection; Tab focuses detail at wide widths, Enter opens detail at narrow widths." />;
    }
    const actions = () => {
      const wanted = new Set(["hitl-resolve", "resume", "assign", "capability-verb"]);
      return actionDescriptors(props.nav, props.snapshots).filter((d: any) => wanted.has(d.id));
    };
    return (
      <DetailScroll>
        <DetailHeader
          kicker={subTab() === "hitl" ? `HITL TASK ${row.id}` : `TASK ${row.id}`}
          title={row.title}
          right={`P${row.priority ?? "—"} · ${row.status}`}
          rightColor={statusColor(row.status)}
          accent={accent()}
        />
        <Show when={props.overlay}>
          <text fg={theme.muted} marginTop={1}>Esc back to list · selection stays intact</text>
        </Show>
        <Show when={subTab() === "hitl"}>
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
            <text fg={theme.hitl} attributes={TextAttributes.BOLD}>{`${glyphs.brand} HUMAN DECISION`}</text>
            <text fg={theme.text} flexShrink={1}>
              review the target, then <span style={{ fg: theme.hitl, bold: true }}>r</span> resolve
            </text>
          </box>
        </Show>
        <DetailLine label="status" color={statusColor(row.status)}>
          {`${statusGlyph(row.status)} ${row.status}${row.gateType ? ` · gate ${row.gateType}` : ""}${subTab() === "hitl" ? ` · parked ${formatAge(row.blockedAt ?? row.updatedAt, now())}` : ""}`}
        </DetailLine>
        <DetailLine label="assignee">{formatPair(row.assigneeHarness, row.assigneeAgent)}</DetailLine>
        <DetailLine label="tags">{row.tags?.length ? row.tags.map((c: string) => `[${c}]`).join(" ") : "—"}</DetailLine>
        <DetailLine label="caps">{row.capabilities?.length ? row.capabilities.map((c: string) => `[${c}]`).join(" ") : "—"}</DetailLine>
        <DetailLine label="attempts">{String(row.attemptCount ?? 0)}</DetailLine>
        <Show when={row.executionKind || row.ownerTeam || row.size}>
          <DetailLine label="meta">{[row.executionKind, row.ownerTeam, row.size].filter(Boolean).join(" · ") || "—"}</DetailLine>
        </Show>
        <DetailLine label="story/epic">{`${row.storyTitle ?? "—"}${row.epicTitle ? ` / ${row.epicTitle}` : ""}`}</DetailLine>
        <Show when={row.description}>
          <DetailSection title="DESCRIPTION">
            <text fg={theme.text} wrapMode="word">{row.description}</text>
          </DetailSection>
        </Show>
        <Show when={row.acceptance}>
          <DetailSection title="ACCEPTANCE">
            <text fg={theme.text} wrapMode="word">{row.acceptance}</text>
          </DetailSection>
        </Show>
        <Show when={subTab() === "hitl"}>
          <DetailSection title="ARTIFACTS (review target first)" empty="No artifacts attached" accent={theme.hitl}>
            <For each={row.artifacts ?? []}>
              {(a: any) => (
                <box flexDirection="row" gap={1}>
                  <text fg={theme.accent}>{a.label ?? a.uri ?? a.id ?? "artifact"}</text>
                  <text fg={theme.muted}>{a.kind ?? "file"}</text>
                  <Show when={a.via}>
                    <text fg={theme.dim}>{`via ${a.via}`}</text>
                  </Show>
                </box>
              )}
            </For>
          </DetailSection>
          <DetailSection title="PARKED PARENTS" empty="No parked parents">
            <For each={row.parents ?? []}>
              {(p: any) => (
                <box flexDirection="row" gap={1}>
                  <text fg={theme.accent}>{p.id}</text>
                  <text fg={theme.text}>{p.title}</text>
                  <text fg={statusColor(p.status)}>{`${statusGlyph(p.status)} ${p.status}`}</text>
                </box>
              )}
            </For>
          </DetailSection>
        </Show>
        <KbdLine label="actions:" items={actions().map((d: any) => ({ key: d.key, label: d.label, disabled: !d.available, reason: d.reason }))} />
      </DetailScroll>
    );
  }

  return (
    <box flexDirection="column" flexGrow={1} width="100%">
      <SubTabs
        tabs={tabs()}
        current={subTab()}
        activeFilters={props.activeFilters}
        accent={accent()}
        onSelect={(id) => props.onSelectSubTab?.(id)}
      />
      {contextStrip()}
      <Show when={props.loading}>
        <box paddingX={1}><Spinner label="refreshing queues…" /></box>
      </Show>
      <Show when={props.error}>
        <box paddingX={1}>
          <text fg={theme.danger}>{`fetch error: ${props.error} · Ctrl+R retry`}</text>
        </box>
      </Show>
      <MasterDetail
        wide={Boolean(props.wide)}
        overlay={Boolean(props.overlay)}
        focus={props.focus}
        listTitle={subTab() === "hitl" ? "DECISION QUEUE" : "READY QUEUE"}
        listMeta={`${rows().length} shown`}
        detailTitle={subTab() === "hitl" ? "DECISION DETAIL" : "TASK DETAIL"}
        detailMeta={selected()?.id ?? "no selection"}
        listAccent={accent()}
        detailAccent={accent()}
        renderList={list}
        renderDetail={detail}
      />
    </box>
  );
}
