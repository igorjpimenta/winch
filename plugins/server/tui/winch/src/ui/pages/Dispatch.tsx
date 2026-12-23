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
import { KbdLine } from "../molecules/KbdLine.tsx";
import { actionDescriptors, subtabListFor } from "../../state/viewModel.ts";
import { formatAge, formatClock, formatCountdown, formatPair, statusColor, statusGlyph, truncate } from "../format.ts";
import { theme, glyphs } from "../theme.ts";

export function DispatchView(props: any) {
  const subTab = () => props.nav.subTabs.dispatch;
  const tabs = () => subtabListFor("dispatch", props.snapshots, props.nav);
  const summary = () => props.snapshots.dispatch?.summary ?? null;
  const rows = () => props.rows ?? [];
  const selected = () => props.selectedRow;
  const now = () => props.now ?? Date.now();
  const width = () => props.width ?? 100;
  const listWidth = () => Math.max(28, Math.floor(width() * (props.wide ? 0.46 : 1)) - 6);

  function summaryStrip() {
    const s = summary();
    if (!s) return null;
    const fmt = (obj: any, keys: string[]) => keys.map((k) => `${obj?.[k] ?? 0} ${k}`).join(" · ");
    return (
      <box flexDirection="row" width="100%" flexShrink={0} paddingX={1} gap={2} backgroundColor={theme.panelAlt}>
        <text wrapMode="word">
          <span style={{ fg: theme.ok, bold: true }}>{`${glyphs.dot} ENDPOINTS `}</span>
          <span style={{ fg: theme.muted }}>{fmt(s.endpoints, ["active", "suspect", "disabled"])}</span>
          <span style={{ fg: theme.dim }}>{"  │  "}</span>
          <span style={{ fg: theme.warn, bold: true }}>DELIVERIES </span>
          <span style={{ fg: theme.muted }}>{fmt(s.deliveries, ["pending", "dead", "delivered"])}</span>
          <span style={{ fg: theme.dim }}>{"  │  "}</span>
          <span style={{ fg: theme.accentAlt, bold: true }}>ADMISSIONS </span>
          <span style={{ fg: theme.muted }}>{fmt(s.admissions, ["queued", "offered", "active"])}</span>
        </text>
      </box>
    );
  }

  function endpointsList() {
    if (!rows().length) {
      return (
        <EmptyState
          title={props.tabState.filter || props.tabState.statusFilter !== "all" ? "No endpoints match the filter" : "No webhook endpoints"}
          hint={props.tabState.filter || props.tabState.statusFilter !== "all" ? "Press x to clear filters." : "Register endpoints with winch dispatch register or MCP."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `dispatch-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <box flexDirection="row" gap={1} paddingX={1} backgroundColor={theme.panelHeader}>
          <text fg={theme.dim} attributes={TextAttributes.BOLD}>{"STATE       TOPIC/ID                      HARNESS        FAIL"}</text>
        </box>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            const lease = () => (row.managed && row.leaseUntil ? formatCountdown(row.leaseUntil, now()) : "—");
            return (
              <SelectRow
                id={`dispatch-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={row.state === "suspect" || row.state === "disabled" ? theme.warn : theme.accent}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={statusColor(row.state)}>{`${statusGlyph(row.state)} ${row.state}`}</text>
                  <text fg={theme.accent} attributes={TextAttributes.BOLD}>{truncate(`${row.topic}/${row.id}`, 28)}</text>
                  <text fg={theme.muted}>{truncate(row.harness ?? "—", 12)}</text>
                  <text fg={row.failureCount ? theme.warn : theme.dim}>{String(row.failureCount ?? 0)}</text>
                  <box flexGrow={1} />
                  <text fg={row.lastError ? theme.danger : theme.dim}>{truncate(row.lastError ?? lease(), Math.max(8, listWidth() / 4))}</text>
                </box>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function deliveriesList() {
    if (!rows().length) {
      return (
        <EmptyState
          title={props.tabState.filter || props.tabState.statusFilter !== "all" ? "No deliveries match the filter" : "No webhook deliveries"}
          hint={props.tabState.filter || props.tabState.statusFilter !== "all" ? "Press x to clear filters." : "Deliveries appear when admissions are offered to consumers."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `dispatch-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <box flexDirection="row" gap={1} paddingX={1} backgroundColor={theme.panelHeader}>
          <text fg={theme.dim} attributes={TextAttributes.BOLD}>{"STATUS        TOPIC/CONSUMER          ADM#     TRY  LAST"}</text>
        </box>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            return (
              <SelectRow
                id={`dispatch-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={row.status === "dead" ? theme.danger : theme.accent}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={statusColor(row.status)}>{`${statusGlyph(row.status)} ${row.status}`}</text>
                  <text fg={theme.accent} attributes={TextAttributes.BOLD}>{truncate(row.consumerId ?? "—", 22)}</text>
                  <text fg={theme.muted}>{truncate(row.admissionId ?? "—", 12)}</text>
                  <text fg={theme.muted}>{`#${row.attemptNo ?? "—"}`}</text>
                  <text fg={theme.muted}>{`${row.attempts ?? 0}×`}</text>
                  <text fg={row.lastStatus && row.lastStatus >= 400 ? theme.danger : theme.dim}>{row.lastStatus ? `HTTP ${row.lastStatus}` : row.lastError ? "error" : "—"}</text>
                  <box flexGrow={1} />
                  <text fg={theme.dim}>{row.deadAt ? `dead ${formatAge(row.deadAt, now())}` : row.deliveredAt ? `delivered ${formatAge(row.deliveredAt, now())}` : row.nextAt ? `next ${formatAge(row.nextAt, now())}` : ""}</text>
                </box>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function admissionsList() {
    if (!rows().length) {
      return (
        <EmptyState
          title={props.tabState.filter || props.tabState.statusFilter !== "all" ? "No admissions match the filter" : "No admissions"}
          hint={props.tabState.filter || props.tabState.statusFilter !== "all" ? "Press x to clear filters." : "Queued dispatches appear here while consumers are offered."}
        />
      );
    }
    return (
      <ScrollList selectedId={selected() ? `dispatch-row-${selected().key}` : null} focused={props.focus === "list" && !props.overlay}>
        <box flexDirection="row" gap={1} paddingX={1} backgroundColor={theme.panelHeader}>
          <text fg={theme.dim} attributes={TextAttributes.BOLD}>{"STATUS        KIND      ITEM                  PAIR              OFFERS  ATTEMPT"}</text>
        </box>
        <For each={rows()}>
          {(row) => {
            const isSelected = () => selected()?.key === row.key;
            return (
              <SelectRow
                id={`dispatch-row-${row.key}`}
                selected={isSelected()}
                activeFocus={props.focus === "list" && !props.overlay}
                accent={theme.accentAlt}
                onSelect={() => props.onSelectRow?.(row.key, rows().indexOf(row))}
              >
                <box flexDirection="row" gap={1} width="100%">
                  <text fg={statusColor(row.status)}>{`${statusGlyph(row.status)} ${row.status}`}</text>
                  <text fg={theme.accentAlt}>{row.kind ?? "—"}</text>
                  <text fg={theme.accent}>{truncate(`${row.itemId ?? "—"}${row.itemTitle ? ` ${row.itemTitle}` : ""}`, 28)}</text>
                  <text fg={theme.muted}>{formatPair(row.harness, row.agentId)}</text>
                  <text fg={theme.muted}>{String(row.offers ?? 0)}</text>
                  <text fg={theme.muted}>{`#${row.attemptNo ?? "—"} ${row.executorId ?? ""}`}</text>
                </box>
              </SelectRow>
            );
          }}
        </For>
      </ScrollList>
    );
  }

  function list() {
    if (!props.snapshots.dispatch && !props.loading) {
      return <EmptyState title={props.error ? `dispatch failed to load: ${props.error}` : "No dispatch snapshot"} hint="Ctrl+R retries the fetch." tone={props.error ? "danger" : "muted"} />;
    }
    if (subTab() === "endpoints") return endpointsList();
    if (subTab() === "deliveries") return deliveriesList();
    return admissionsList();
  }

  function detail() {
    const row = selected();
    if (!row) {
      return <EmptyState title={`Select a ${subTab() === "endpoints" ? "webhook endpoint" : subTab() === "deliveries" ? "delivery" : "admission"}`} hint="j/k moves selection; Tab focuses detail." />;
    }
    if (subTab() === "endpoints") {
      const actions = () => actionDescriptors(props.nav, props.snapshots).filter((d: any) => d.id === "webhook-test" || d.id === "webhook-revoke");
      const summary = () => props.snapshots.dispatch?.summary;
      const matchingDeliveries = () => (props.snapshots.dispatch?.deliveries ?? []).filter((d: any) => d.consumerId === row.id).slice(0, 5);
      const matchingAdmissions = () => (props.snapshots.dispatch?.admissions ?? []).filter((a: any) => a.harness === row.harness).slice(0, 5);
      return (
        <DetailScroll>
          <DetailHeader kicker={`ENDPOINT ${row.topic}/${row.id}`} title={row.executorId ?? row.id} right={`${statusGlyph(row.state)} ${row.state}`} rightColor={statusColor(row.state)} accent={row.state === "suspect" ? theme.warn : theme.accent} />
          <DetailLine label="state" color={statusColor(row.state)}>{`${statusGlyph(row.state)} ${row.state} · harness ${row.harness ?? "—"} · executor ${row.executorId ?? "—"}`}</DetailLine>
          <DetailLine label="url">{row.url}</DetailLine>
          <DetailLine label="host/path">{row.hostPath}</DetailLine>
          <DetailLine label="timeout">{`${row.timeoutMs ?? "—"}ms · failures ${row.failureCount ?? 0} · lease ${row.managed ? "managed" : "unmanaged"}`}</DetailLine>
          <Show when={row.lastError}>
            <DetailLine label="lastError" color={theme.danger}>{row.lastError}</DetailLine>
          </Show>
          <DetailLine label="generation">{`${row.generation ?? 0} · lastSeen ${row.lastSeenAt ? `${formatAge(row.lastSeenAt, now())} ago` : "—"} · leaseUntil ${row.leaseUntil ? formatClock(row.leaseUntil) : "—"}`}</DetailLine>
          <DetailLine label="disabledAt">{row.disabledAt ? formatClock(row.disabledAt) : "—"}</DetailLine>
          <DetailLine label="bearer">{row.bearerSet ? "set (never shown)" : "unset"}</DetailLine>
          <DetailSection title="SUMMARY">
            <text fg={theme.muted}>{`endpoints active ${summary()?.endpoints?.active ?? 0} suspect ${summary()?.endpoints?.suspect ?? 0} disabled ${summary()?.endpoints?.disabled ?? 0}`}</text>
            <text fg={theme.muted}>{`deliveries pending ${summary()?.deliveries?.pending ?? 0} delivering ${summary()?.deliveries?.delivering ?? 0} dead ${summary()?.deliveries?.dead ?? 0} delivered ${summary()?.deliveries?.delivered ?? 0}`}</text>
            <text fg={theme.muted}>{`admissions queued ${summary()?.admissions?.queued ?? 0} offered ${summary()?.admissions?.offered ?? 0} active ${summary()?.admissions?.active ?? 0}`}</text>
          </DetailSection>
          <DetailSection title="DELIVERIES" empty="No deliveries for this consumer">
            <For each={matchingDeliveries()}>
              {(d: any) => <text fg={theme.muted}>{`${statusGlyph(d.status)} ${d.status} · ${d.consumerId} · ${d.id} · attempts ${d.attempts}`}</text>}
            </For>
          </DetailSection>
          <DetailSection title="ADMISSIONS" empty="No admissions for this harness">
            <For each={matchingAdmissions()}>
              {(a: any) => <text fg={theme.muted}>{`${statusGlyph(a.status)} ${a.status} · ${a.kind} · ${a.itemId}`}</text>}
            </For>
          </DetailSection>
          <KbdLine label="actions:" items={actions().map((d: any) => ({ key: d.key, label: d.label, disabled: !d.available, reason: d.reason }))} />
          <Show when={props.overlay}><text fg={theme.muted} marginTop={1}>Esc back to list · selection stays intact</text></Show>
        </DetailScroll>
      );
    }
    if (subTab() === "deliveries") {
      return (
        <DetailScroll>
          <DetailHeader kicker={`DELIVERY ${row.id}`} title={row.consumerId ?? "consumer"} right={`${statusGlyph(row.status)} ${row.status}`} rightColor={statusColor(row.status)} accent={row.status === "dead" ? theme.danger : theme.accent} />
          <DetailLine label="status" color={statusColor(row.status)}>{statusGlyph(row.status) + " " + row.status}</DetailLine>
          <DetailLine label="admission">{`${row.admissionId} · attempt #${row.attemptNo} · event ${row.eventId ?? "—"}`}</DetailLine>
          <DetailLine label="attempts">{`${row.attempts ?? 0}`}</DetailLine>
          <DetailLine label="last">{row.lastStatus ? `HTTP ${row.lastStatus}` : "—"}{row.lastError ? ` · ${row.lastError}` : ""}</DetailLine>
          <DetailLine label="nextAt">{row.nextAt ? `${formatClock(row.nextAt)} (${formatAge(row.nextAt, now())})` : "—"}</DetailLine>
          <DetailLine label="created">{`${formatClock(row.createdAt)} · updated ${formatClock(row.updatedAt)}`}</DetailLine>
          <DetailLine label="deliveredAt">{row.deliveredAt ? formatClock(row.deliveredAt) : "—"}</DetailLine>
          <DetailLine label="settledAt">{row.settledAt ? formatClock(row.settledAt) : "—"}</DetailLine>
          <DetailLine label="deadAt">{row.deadAt ? formatClock(row.deadAt) : "—"}</DetailLine>
          <Show when={row.lastError}>
            <DetailSection title="ERROR" accent={theme.danger}>
              <text fg={theme.danger} wrapMode="word">{row.lastError}</text>
            </DetailSection>
          </Show>
          <text fg={theme.dim} marginTop={1}>Deliveries are read-only.</text>
          <Show when={props.overlay}><text fg={theme.muted} marginTop={1}>Esc back to list · selection stays intact</text></Show>
        </DetailScroll>
      );
    }
    return (
      <DetailScroll>
        <DetailHeader kicker={`ADMISSION ${row.id}`} title={row.itemTitle ?? row.itemId} right={`${statusGlyph(row.status)} ${row.status}`} rightColor={statusColor(row.status)} accent={theme.accentAlt} />
        <DetailLine label="status" color={statusColor(row.status)}>{statusGlyph(row.status) + " " + row.status}</DetailLine>
        <DetailLine label="kind/item">{`${row.kind} · ${row.itemId}${row.itemTitle ? ` ${row.itemTitle}` : ""}`}</DetailLine>
        <DetailLine label="pair">{formatPair(row.harness, row.agentId)}</DetailLine>
        <DetailLine label="event">{row.eventId ?? "—"}</DetailLine>
        <DetailLine label="offers">{`${row.offers ?? 0}`}</DetailLine>
        <DetailLine label="attempt">{`#${row.attemptNo ?? "—"} · executor ${row.executorId ?? "—"} · active consumer ${row.activeConsumerId ?? "—"}`}</DetailLine>
        <DetailLine label="lease">{`epoch ${row.leaseEpoch ?? 0} · until ${row.leaseUntil ? `${formatClock(row.leaseUntil)} (${formatCountdown(row.leaseUntil, now())})` : "—"}`}</DetailLine>
        <DetailLine label="times">{`created ${formatClock(row.createdAt)} · offered ${row.offeredAt ? formatClock(row.offeredAt) : "—"} · accepted ${row.acceptedAt ? formatClock(row.acceptedAt) : "—"} · ended ${row.endedAt ? formatClock(row.endedAt) : "—"}`}</DetailLine>
        <text fg={theme.dim} marginTop={1}>Admissions are read-only.</text>
        <Show when={props.overlay}><text fg={theme.muted} marginTop={1}>Esc back to list · selection stays intact</text></Show>
      </DetailScroll>
    );
  }

  const detailTitle = () => (subTab() === "endpoints" ? "ENDPOINT DETAIL" : subTab() === "deliveries" ? "DELIVERY DETAIL" : "ADMISSION DETAIL");
  const listTitle = () => (subTab() === "endpoints" ? "ENDPOINT LIST" : subTab() === "deliveries" ? "DELIVERY LIST" : "ADMISSION LIST");

  return (
    <box flexDirection="column" flexGrow={1} width="100%">
      <SubTabs tabs={tabs()} current={subTab()} activeFilters={props.activeFilters} onSelect={(id) => props.onSelectSubTab?.(id)} />
      {summaryStrip()}
      <Show when={props.loading}><box paddingX={1}><Spinner label="refreshing dispatch…" /></box></Show>
      <Show when={props.error}><box paddingX={1}><text fg={theme.danger}>{`fetch error: ${props.error} · Ctrl+R retry`}</text></box></Show>
      <MasterDetail
        wide={Boolean(props.wide)}
        overlay={Boolean(props.overlay)}
        focus={props.focus}
        listTitle={listTitle()}
        listMeta={`${rows().length} shown`}
        detailTitle={detailTitle()}
        detailMeta={selected()?.id ?? "no selection"}
        renderList={list}
        renderDetail={detail}
      />
    </box>
  );
}
