import { For, Index, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { DialogFrame, DialogFooterHints } from "./DialogFrame.tsx";
import { theme } from "../../core/theme.ts";

export function DialogPrompt(props: {
  title: string;
  subtitle?: string;
  size?: "medium" | "large" | "xlarge";
  fields: Array<{
    name: string;
    label: string;
    value: string;
    placeholder?: string;
    hint?: string;
    required?: boolean;
    error?: string | null;
  }>;
  focusIndex: number;
  onInput: (name: string, value: string) => void;
  infoLines?: string[];
  errorText?: string | null;
  pending?: boolean;
  confirmLabel?: string;
  destructive?: boolean;
  extraHints?: Array<{ key: string; label: string }>;
}) {
  const dimensions = useTerminalDimensions();
  const inputWidth = () => Math.max(20, (props.size === "xlarge" ? 116 : props.size === "large" ? 88 : 60) - 8);
  return (
    <DialogFrame
      title={props.title}
      subtitle={props.subtitle}
      size={props.size ?? "large"}
      footer={
        <DialogFooterHints
          hints={[
            ...(props.extraHints ?? []),
            { key: "Enter", label: props.pending ? "submitting…" : props.confirmLabel ?? "confirm", disabled: Boolean(props.pending) },
            { key: "Tab", label: "next field" },
            { key: "Shift+Tab", label: "prev field" },
            { key: "Esc", label: props.pending ? "close (request continues)" : "cancel" },
          ]}
        />
      }
    >
      <box gap={1} width="100%">
        <Show when={props.infoLines?.length}>
          <box flexDirection="column">
            <For each={props.infoLines}>{(line) => <text fg={theme.muted} wrapMode="word">{line}</text>}</For>
          </box>
        </Show>
        <Index each={props.fields}>
          {(field, idx) => (
            <box flexDirection="column" width="100%" gap={0}>
              <box flexDirection="row" justifyContent="space-between" width="100%">
                <text fg={theme.text} attributes={TextAttributes.BOLD}>
                  {`${field().label}${field().required ? " *" : ""}`}
                </text>
                <Show when={field().hint}>
                  <text fg={theme.dim}>{field().hint}</text>
                </Show>
              </box>
              <box
                width="100%"
                border
                borderStyle="single"
                borderColor={field().error ? theme.danger : props.focusIndex === idx && !props.pending ? theme.accent : theme.border}
                backgroundColor={theme.panelAlt}
                paddingX={1}
                height={3}
              >
                <input
                  value={field().value}
                  focused={!props.pending && props.focusIndex === idx}
                  placeholder={field().placeholder ?? ""}
                  onInput={(value) => props.onInput(field().name, value)}
                />
              </box>
              <Show when={field().error}>
                <text fg={theme.danger} wrapMode="word">{field().error}</text>
              </Show>
            </box>
          )}
        </Index>
        <Show when={props.errorText}>
          <box border borderStyle="single" borderColor={theme.danger} backgroundColor={theme.panelAlt} paddingX={1} paddingY={0} width="100%">
            <text fg={theme.danger} wrapMode="word">{props.errorText}</text>
          </box>
        </Show>
        <Show when={props.pending}>
          <text fg={theme.warn} wrapMode="word">
            action in flight — Esc returns to the console; the request continues on the daemon and this target stays busy until it settles.
          </text>
        </Show>
      </box>
    </DialogFrame>
  );
}
