import { For, Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { theme, glyphs } from "../theme.ts";

export function ContextStrip(props: {
  accent?: string;
  tone?: "hitl" | "default" | "ready";
  glyph?: string;
  label: string;
  caption?: string;
  metrics?: Array<{ label?: string; value: string; color?: string }>;
  rightText?: string;
  rightColor?: string;
}) {
  const accent = () => props.accent ?? (props.tone === "hitl" ? theme.hitl : theme.accent);
  const background = () => (props.tone === "hitl" ? theme.hitlSoft : theme.panelAlt);
  return (
    <box
      flexDirection="row"
      width="100%"
      flexShrink={0}
      paddingX={1}
      gap={1}
      alignItems="center"
      justifyContent="space-between"
      backgroundColor={background()}
    >
      <box flexDirection="row" gap={1} alignItems="center" flexShrink={1}>
        <text fg={accent()} attributes={TextAttributes.BOLD}>
          {`${props.glyph ?? glyphs.focusSoft} ${props.label}`}
        </text>
        <Show when={props.caption}>
          <text fg={theme.dim}>·</text>
          <text fg={theme.muted} wrapMode="none" flexShrink={1}>{props.caption}</text>
        </Show>
      </box>
      <box flexDirection="row" gap={2} alignItems="center" flexShrink={0}>
        <For each={props.metrics ?? []}>
          {(metric) => (
            <text wrapMode="none">
              <Show when={metric.label}>
                <span style={{ fg: theme.dim }}>{`${metric.label} `}</span>
              </Show>
              <span style={{ fg: metric.color ?? theme.text, bold: true }}>{metric.value}</span>
            </text>
          )}
        </For>
        <Show when={props.rightText}>
          <text fg={props.rightColor ?? theme.muted} wrapMode="none">{props.rightText}</text>
        </Show>
      </box>
    </box>
  );
}
