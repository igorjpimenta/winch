import { For, Show } from "solid-js";
import { theme } from "../../core/theme.ts";
import type { ToastItem } from "../../state/toasts.ts";

function toastColor(kind: string) {
  if (kind === "success") return theme.success;
  if (kind === "warning") return theme.warning;
  return theme.info;
}

export function ToastHost(props: { visible: ToastItem[]; pendingCount: number; onDismiss: (id: number) => void }) {
  return (
    <Show when={props.visible.length > 0 || props.pendingCount > 0}>
      <box position="absolute" bottom={3} right={2} zIndex={2600} width={54} flexDirection="column" gap={1}>
        <For each={props.visible}>
          {(toast) => (
            <box
              border
              borderStyle="rounded"
              borderColor={toastColor(toast.kind)}
              backgroundColor={theme.panelAlt}
              paddingX={1}
              width="100%"
              onMouseUp={() => props.onDismiss(toast.id)}
            >
              <box flexDirection="row" gap={1} width="100%">
                <text fg={toastColor(toast.kind)}>{toast.kind === "success" ? "✓" : toast.kind === "warning" ? "!" : "i"}</text>
                <box flexGrow={1} flexShrink={1}>
                  <text fg={theme.text} wrapMode="word">
                    {toast.count > 1 ? `${toast.message} ×${toast.count}` : toast.message}
                  </text>
                </box>
                <text fg={theme.dim}>×</text>
              </box>
            </box>
          )}
        </For>
        <Show when={props.pendingCount > 0}>
          <text fg={theme.muted}>{`+${props.pendingCount} more`}</text>
        </Show>
      </box>
    </Show>
  );
}
