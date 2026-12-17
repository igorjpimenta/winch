import { For, Show } from "solid-js";
import { DialogFrame, DialogFooterHints } from "./DialogFrame.tsx";
import { theme } from "../../core/theme.ts";

export function DialogAlert(props: {
  title: string;
  subtitle?: string;
  tone?: "success" | "warning" | "danger" | "info";
  message: string;
  lines?: string[];
  body?: any;
  size?: "medium" | "large" | "xlarge";
  extraHints?: Array<{ key: string; label: string }>;
  footerNote?: string;
}) {
  const toneColor = () => {
    if (props.tone === "danger") return theme.danger;
    if (props.tone === "warning") return theme.warning;
    if (props.tone === "success") return theme.success;
    return theme.info;
  };
  return (
    <DialogFrame
      title={props.title}
      subtitle={props.subtitle}
      size={props.size ?? "large"}
      footer={
        <DialogFooterHints
          hints={[
            ...(props.extraHints ?? []),
            { key: "Enter", label: "close" },
            { key: "Esc", label: "close" },
          ]}
        />
      }
    >
      <box gap={1} width="100%">
        <text fg={toneColor()} wrapMode="word">{props.message}</text>
        <Show when={props.lines?.length}>
          <box border borderStyle="single" borderColor={theme.border} backgroundColor={theme.panelAlt} paddingX={1} paddingY={1} width="100%">
            <For each={props.lines}>{(line) => <text fg={theme.text} wrapMode="word">{line}</text>}</For>
          </box>
        </Show>
        {props.body}
        <Show when={props.footerNote}>
          <text fg={theme.muted} wrapMode="word">{props.footerNote}</text>
        </Show>
      </box>
    </DialogFrame>
  );
}
