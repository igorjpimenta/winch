import { For, Show } from "solid-js";
import { DialogFrame, DialogFooterHints } from "./DialogFrame.tsx";
import { theme } from "../../core/theme.ts";

export function DialogConfirm(props: {
  title: string;
  message: string;
  lines?: string[];
  confirmLabel?: string;
  destructive?: boolean;
  pending?: boolean;
  errorText?: string | null;
  extraHints?: Array<{ key: string; label: string }>;
}) {
  return (
    <DialogFrame
      title={props.title}
      size="medium"
      footer={
        <DialogFooterHints
          hints={[
            ...(props.extraHints ?? []),
            { key: "Enter", label: props.pending ? "submitting…" : props.confirmLabel ?? "confirm", disabled: Boolean(props.pending) },
            { key: "Esc", label: props.pending ? "close (request continues)" : "cancel" },
          ]}
        />
      }
    >
      <box gap={1} width="100%">
        <text fg={props.destructive ? theme.warning : theme.text} wrapMode="word">
          {props.message}
        </text>
        <Show when={props.lines?.length}>
          <box border borderStyle="single" borderColor={theme.border} backgroundColor={theme.panelAlt} paddingX={1} paddingY={1} width="100%">
            <For each={props.lines}>{(line) => <text fg={theme.muted} wrapMode="word">{line}</text>}</For>
          </box>
        </Show>
        <Show when={props.pending}>
          <text fg={theme.warn} wrapMode="word">
            action in flight — Esc returns to the console; the request continues on the daemon.
          </text>
        </Show>
        <Show when={props.errorText}>
          <box border borderStyle="single" borderColor={theme.danger} backgroundColor={theme.panelAlt} paddingX={1} width="100%">
            <text fg={theme.danger} wrapMode="word">{props.errorText}</text>
          </box>
        </Show>
      </box>
    </DialogFrame>
  );
}
