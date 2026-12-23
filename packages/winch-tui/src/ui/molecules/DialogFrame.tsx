import { Show } from "solid-js";
import { TextAttributes } from "@opentui/core";
import { useTerminalDimensions } from "@opentui/solid";
import { theme, glyphs } from "../theme.ts";

export type DialogSize = "medium" | "large" | "xlarge";

export function dialogWidth(size: DialogSize | undefined, terminalWidth: number) {
  const base = size === "xlarge" ? 116 : size === "large" ? 88 : 60;
  return Math.max(16, Math.min(base, Math.max(16, terminalWidth - 2)));
}

export function DialogFrame(props: {
  title: string;
  subtitle?: string;
  size?: DialogSize;
  zIndex?: number;
  width?: number;
  accent?: string;
  children?: any;
  footer?: any;
}) {
  const dimensions = useTerminalDimensions();
  const width = () => props.width ?? dialogWidth(props.size, dimensions().width);
  const accent = () => props.accent ?? theme.accent;
  return (
    <box
      position="absolute"
      left={0}
      top={0}
      width={dimensions().width}
      height={dimensions().height}
      alignItems="center"
      justifyContent="center"
      backgroundColor={theme.overlay}
      zIndex={props.zIndex ?? 3000}
    >
      <box
        width={width()}
        border
        borderStyle="rounded"
        borderColor={accent()}
        backgroundColor={theme.panel}
        paddingX={2}
        paddingY={1}
        gap={1}
      >
        <box flexDirection="row" justifyContent="space-between" width="100%" gap={2} alignItems="center">
          <text attributes={TextAttributes.BOLD} fg={theme.textStrong}>
            <span style={{ fg: accent() }}>{`${glyphs.brand} `}</span>
            {props.title}
          </text>
          <Show when={props.subtitle}>
            <text fg={theme.muted} bg={theme.chipBg}>{` ${props.subtitle} `}</text>
          </Show>
        </box>
        <box width="100%" height={1} backgroundColor={theme.borderSoft} />
        <box width="100%">{props.children}</box>
        <Show when={props.footer}>
          <box width="100%" marginTop={0}>
            {props.footer}
          </box>
        </Show>
      </box>
    </box>
  );
}

export function DialogFooterHints(props: { hints: Array<{ key: string; label: string; disabled?: boolean; reason?: string }> }) {
  return (
    <box flexDirection="row" flexWrap="wrap" gap={2}>
      {props.hints.map((hint) => (
        <text fg={hint.disabled ? theme.dim : theme.muted}>
          <span style={{ fg: hint.disabled ? theme.dim : theme.accent, bold: true }}>{hint.key}</span>
          {` ${hint.label}${hint.disabled && hint.reason ? ` (${hint.reason})` : ""}`}
        </text>
      ))}
    </box>
  );
}
