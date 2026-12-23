import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { SubTabs } from "../molecules/SubTabs.tsx";
import { ScrollList } from "../atoms/ScrollList.tsx";
import { MasterDetail } from "../templates/MasterDetail.tsx";
import { DetailHeader } from "../atoms/DetailHeader.tsx";
import { DetailLine } from "../atoms/DetailLine.tsx";
import { DetailScroll } from "../atoms/DetailScroll.tsx";
import { EmptyState } from "../atoms/EmptyState.tsx";
import { SelectRow } from "../atoms/SelectRow.tsx";
import { Spinner } from "../atoms/Spinner.tsx";
import { DetailSection } from "../molecules/DetailSection.tsx";
import { subtabListFor } from "../../state/viewModel.ts";
import { formatAge, formatClock, formatCost, formatCountdown, formatDuration, formatPair, formatTokens, statusColor, statusGlyph, truncate } from "../format.ts";
import { theme, glyphs } from "../theme.ts";

export function ActivityView(props: any) {
  const subTab = () => props.nav.subTabs.activity;
  const tabs = () => subtabListFor("activity", props.snapshots, props.nav);
  const snapshot = () => props.snapshots.activity;
  const rows = () => props.rows ?? [];
  const selected = () => props.selectedRow;
  const now = () => props.now ?? Date.now();
  const width = () => props.width ?? 100;
  const listWidth = () => Math.max(28, Math.floor(width() * (props.wide ? 0.46 : 1)) - 6);

  function usageStrip() {
    const us = snapshot()?.usageSummary;
    if (!us) return null;
    return (
      <box width="100%" flexShrink={0} paddingX={1} backgroundColor={theme.panelAlt}>
        <text wrapMode="word">
          <span style={{ fg: theme.accentAlt, bold: true }}>{`${glyphs.dot} USAGE `}</span>
          <span style={{ fg: theme.dim }}>all time </span>
          <span style={{ fg: theme.muted }}>{`· calls `}</span><span style={{ fg: theme.text, bold: true }}>{String(us.calls ?? 0)}</span>
          <span style={{ fg: theme.muted }}>{" · in "}</span><span style={{ fg: theme.text, bold: true }}>{formatTokens(us.tokensIn)}</span>
          <span style={{ fg: theme.muted }}>{" · out "}</span><span style={{ fg: theme.text, bold: true }}>{formatTokens(us.tokensOut)}</span>
          <span style={{ fg: theme.muted }}>{" · cache "}</span><span style={{ fg: theme.muted, bold: true }}>{formatTokens(us.cacheRead)}</span>
          <span style={{ fg: theme.muted }}>{" · "}</span><span style={{ fg: theme.warn, bold: true }}>{formatCost(us.costUsd)}</span>
          <span style={{ fg: theme.muted }}>{" · tools "}</span><span style={{ fg: theme.text, bold: true }}>{String(us.toolCalls ?? 0)}</span>
        </text>
      </box>
    );
  }

  function liveList() {
    if (!rows().length) {
      return (
        <EmptyState
          title={props.tabState.filter || props.tabState.statusFilter !== "all" ? "No live attempts match the filter" : "No live attempts"}
          hint={props.tabState.filter || props.tabState.statusFilter !== "all" ? "Press x to clear filters." : "Claimed or running tasks appear here with their lease countdown."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `activity-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            const remaining = () => Number(row.expiresAt ?? 0) - now();
            const urgent = () => remaining() <= 60000;
            const leaseColor = () => (remaining() <= 0 ? theme.danger : remaining() <= 60000 ? theme.warn : theme.muted);
            return (
              <SelectRow
                id={`activity-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={urgent() ? theme.warn : theme.ok}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={statusColor(row.status)}>{`${statusGlyph(row.status)} ${row.status}`}</text>
                  <text fg={theme.accent} attributes={TextAttributes.BOLD}>{row.itemId}</text>
                  <text fg={isSelected() ? theme.textStrong : theme.text} attributes={isSelected() ? TextAttributes.BOLD : undefined} flexShrink={1}>
                    {truncate(row.itemTitle ?? "—", Math.max(10, listWidth() - 42))}
                  </text>
                  <text fg={theme.dim}>{`#${row.attemptNo ?? "—"}`}</text>
                  <box flexGrow={1} />
                  <text fg={leaseColor()} attributes={TextAttributes.BOLD}>{formatCountdown(row.expiresAt, now())}</text>
                </box>
                <text fg={theme.muted}>
                  {truncate(
                    `${formatPair(row.harness, row.agentId)} · heartbeat ${row.heartbeatAt ? `${formatAge(row.heartbeatAt, now())} ago` : "—"} · lease ${row.leaseSeconds ?? "—"}s${row.gateType ? ` · gate ${row.gateType}` : ""}`,
                    listWidth(),
                  )}
                </text>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function attemptsList() {
    if (!rows().length) {
      return (
        <EmptyState
          title={props.tabState.filter || props.tabState.statusFilter !== "all" ? "No attempts match the filter" : "No attempt history"}
          hint={props.tabState.filter || props.tabState.statusFilter !== "all" ? "Press x to clear filters." : "Completed attempts appear after a task claim ends."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `activity-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <box flexDirection="row" gap={1} paddingX={1} backgroundColor={theme.panelHeader}>
          <text fg={theme.dim} attributes={TextAttributes.BOLD}>{"STATUS       ITEM                  #   PAIR             DURATION   GATE/RESULT"}</text>
        </box>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            const duration = () => {
              if (row.endedAt && row.claimedAt) return formatDuration(row.endedAt - row.claimedAt);
              if (row.claimedAt) return formatDuration(now() - row.claimedAt);
              return "—";
            };
            return (
              <SelectRow
                id={`activity-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={theme.accentAlt}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={statusColor(row.status)}>{`${statusGlyph(row.status)} ${row.status}`}</text>
                  <text fg={theme.accent} attributes={TextAttributes.BOLD}>{truncate(`${row.itemId} ${row.itemTitle ?? ""}`, 24)}</text>
                  <text fg={theme.dim}>{`#${row.attemptNo ?? "—"}`}</text>
                  <text fg={theme.muted}>{truncate(formatPair(row.harness, row.agentId), 16)}</text>
                  <text fg={theme.muted}>{duration()}</text>
                  <text fg={theme.dim} flexShrink={1}>{truncate(row.resultSummary ?? row.gateType ?? row.errorType ?? row.externalSessionId ?? "—", Math.max(8, listWidth() / 3))}</text>
                </box>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function usageList() {
    if (!rows().length) {
      return (
        <EmptyState
          title={props.tabState.filter ? "No usage rows match the filter" : "No usage reported yet"}
          hint={props.tabState.filter ? "Press x to clear the filter." : "Agents report usage on task completion or through the usage tool."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `activity-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <box flexDirection="row" gap={1} paddingX={1} backgroundColor={theme.panelHeader}>
          <text fg={theme.dim} attributes={TextAttributes.BOLD}>{"TIME      ITEM                  PAIR             MODEL          IN/OUT/CACHE      COST    TOOLS SRC"}</text>
        </box>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            return (
              <SelectRow
                id={`activity-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={theme.warn}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={theme.muted}>{formatClock(row.at)}</text>
                  <text fg={theme.accent} attributes={TextAttributes.BOLD}>{truncate(`${row.itemId} ${row.itemKind ?? ""}`, 20)}</text>
                  <text fg={theme.muted}>{truncate(formatPair(row.harness, row.agentId), 15)}</text>
                  <text fg={theme.text}>{truncate(row.model ?? "—", 13)}</text>
                  <text fg={theme.muted}>{`${formatTokens(row.tokensIn)}/${formatTokens(row.tokensOut)}/${formatTokens(row.cacheRead)}`}</text>
                  <text fg={theme.warn} attributes={TextAttributes.BOLD}>{formatCost(row.costUsd)}</text>
                  <text fg={theme.muted}>{String(row.toolCalls ?? 0)}</text>
                  <text fg={theme.dim}>{row.source ?? "—"}</text>
                </box>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function list() {
    if (!snapshot() && !props.loading) {
      return <EmptyState title={props.error ? `activity failed to load: ${props.error}` : "No activity snapshot"} hint="Ctrl+R retries the fetch." tone={props.error ? "danger" : "muted"} />;
    }
    if (subTab() === "live") return liveList();
    if (subTab() === "attempts") return attemptsList();
    return usageList();
  }

  function pretty(value: any) {
    if (value == null) return "—";
    if (typeof value === "string") return value;
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
  }

  function detail() {
    const row = selected();
    if (!row) return <EmptyState title={`Select ${subTab() === "live" ? "a live attempt" : subTab() === "attempts" ? "an attempt" : "a usage row"}`} hint="j/k moves selection; Tab focuses detail." />;
    if (subTab() === "live" || subTab() === "attempts") {
      const isLive = subTab() === "live";
      const duration = () => {
        if (row.endedAt && row.claimedAt) return formatDuration(row.endedAt - row.claimedAt);
        if (row.claimedAt) return formatDuration(now() - row.claimedAt);
        return "—";
      };
      return (
        <DetailScroll>
          <DetailHeader kicker={`ATTEMPT ${row.id} · #${row.attemptNo}`} title={row.itemTitle ?? row.itemId} right={`${statusGlyph(row.status)} ${row.status}`} rightColor={statusColor(row.status)} accent={isLive ? theme.ok : theme.accentAlt} />
          <DetailLine label="item" color={theme.accent}>{`${row.itemId}${row.itemTitle ? ` · ${row.itemTitle}` : ""}`}</DetailLine>
          <DetailLine label="harness">{`${row.harness ?? "—"} · agent ${row.agentId ?? "—"} · session ${row.sessionId ?? "—"}`}</DetailLine>
          <DetailLine label="external">{row.externalSessionId ?? "—"}</DetailLine>
          <DetailLine label="consumer">{`${row.consumerId ?? "—"} · owner ${row.ownerInstance ?? "—"} · epoch ${row.leaseEpoch ?? 0}`}</DetailLine>
          <DetailLine label="timing">{`claimed ${row.claimedAt ? formatClock(row.claimedAt) : "—"} · heartbeat ${row.heartbeatAt ? formatClock(row.heartbeatAt) : "—"} · ended ${row.endedAt ? formatClock(row.endedAt) : "—"} · duration ${duration()}`}</DetailLine>
          <DetailLine label="lease">{`${row.leaseSeconds ?? "—"}s${isLive ? ` · expires ${row.expiresAt ? `${formatClock(row.expiresAt)} (${formatCountdown(row.expiresAt, now())})` : "—"}` : ""}`}</DetailLine>
          <DetailLine label="gate">{`${row.gateType ?? "—"}`}</DetailLine>
          <Show when={row.resultSummary}>
            <DetailLine label="result">{row.resultSummary}</DetailLine>
          </Show>
          <Show when={row.errorType}>
            <DetailLine label="errorType" color={theme.danger}>{row.errorType}</DetailLine>
          </Show>
          <DetailSection title="GATE RECORD" empty="No gate record">
            <text fg={theme.muted} wrapMode="word">{pretty(row.gateRecord)}</text>
          </DetailSection>
          <DetailSection title="RESULT" empty="No result payload">
            <text fg={theme.muted} wrapMode="word">{pretty(row.result)}</text>
          </DetailSection>
          <Show when={props.overlay}><text fg={theme.muted} marginTop={1}>Esc back to list · selection stays intact</text></Show>
        </DetailScroll>
      );
    }
    return (
      <DetailScroll>
        <DetailHeader kicker={`USAGE #${row.id}`} title={row.model ?? "model —"} right={formatCost(row.costUsd)} rightColor={theme.warn} accent={theme.warn} />
        <DetailLine label="at">{`${formatClock(row.at)} · source ${row.source ?? "—"} · turn ${row.turnRef ?? "—"}`}</DetailLine>
        <DetailLine label="item" color={theme.accent}>{`${row.itemId}${row.itemKind ? ` (${row.itemKind})` : ""}`}</DetailLine>
        <DetailLine label="pair">{formatPair(row.harness, row.agentId)}</DetailLine>
        <DetailLine label="session">{`${row.externalSessionId ?? "—"} · ${row.sessionId ?? "—"} · attempt ${row.attemptId ?? "—"}`}</DetailLine>
        <DetailLine label="tokens">{`in ${row.tokensIn ?? 0} · out ${row.tokensOut ?? 0} · cache ${row.cacheRead ?? 0}`}</DetailLine>
        <DetailLine label="cost">{`${formatCost(row.costUsd)} · tool calls ${row.toolCalls ?? 0}`}</DetailLine>
        <Show when={props.overlay}><text fg={theme.muted} marginTop={1}>Esc back to list · selection stays intact</text></Show>
      </DetailScroll>
    );
  }

  const listTitle = () => (subTab() === "live" ? "LIVE ATTEMPTS" : subTab() === "attempts" ? "ATTEMPT HISTORY" : "USAGE LEDGER");
  const detailTitle = () => (subTab() === "live" ? "LIVE DETAIL" : subTab() === "attempts" ? "ATTEMPT DETAIL" : "USAGE DETAIL");

  return (
    <box flexDirection="column" flexGrow={1} width="100%">
      <SubTabs tabs={tabs()} current={subTab()} activeFilters={props.activeFilters} accent={subTab() === "live" ? theme.ok : theme.accentAlt} onSelect={(id) => props.onSelectSubTab?.(id)} />
      <Show when={subTab() === "usage"}>{usageStrip()}</Show>
      <Show when={props.loading}><box paddingX={1}><Spinner label="refreshing activity…" /></box></Show>
      <Show when={props.error}><box paddingX={1}><text fg={theme.danger}>{`fetch error: ${props.error} · Ctrl+R retry`}</text></box></Show>
      <MasterDetail
        wide={Boolean(props.wide)}
        overlay={Boolean(props.overlay)}
        focus={props.focus}
        listTitle={listTitle()}
        listMeta={`${rows().length} shown`}
        detailTitle={detailTitle()}
        detailMeta={selected()?.id ?? "no selection"}
        listAccent={subTab() === "live" ? theme.ok : theme.accentAlt}
        detailAccent={subTab() === "live" ? theme.ok : theme.accentAlt}
        renderList={list}
        renderDetail={detail}
      />
    </box>
  );
}
