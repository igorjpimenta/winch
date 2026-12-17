import { Show } from "solid-js";
import { DialogPrompt } from "../molecules/DialogPrompt.tsx";
import { DialogConfirm } from "../molecules/DialogConfirm.tsx";
import { DialogAlert } from "../molecules/DialogAlert.tsx";
import { formatActionError } from "../../state/actionDialogs.ts";

export function ActionModal(props: { modal: any; onInput: (name: string, value: string) => void }) {
  const modal = () => props.modal;
  return (
    <Show when={modal()}>
      <Show when={modal().type === "form"}>
        <DialogPrompt
          title={modal().title}
          subtitle={modal().subtitle}
          size={modal().size ?? "large"}
          fields={modal().fields ?? []}
          focusIndex={modal().focusIndex ?? 0}
          onInput={props.onInput}
          infoLines={modal().infoLines}
          errorText={formatActionError(modal().error)}
          pending={Boolean(modal().pending)}
          confirmLabel={modal().confirmLabel}
          destructive={Boolean(modal().destructive)}
          extraHints={modal().extraHints}
        />
      </Show>
      <Show when={modal().type === "confirm"}>
        <DialogConfirm
          title={modal().title}
          message={modal().message}
          lines={modal().lines}
          confirmLabel={modal().confirmLabel}
          destructive={Boolean(modal().destructive)}
          pending={Boolean(modal().pending)}
          errorText={formatActionError(modal().error)}
          extraHints={modal().extraHints}
        />
      </Show>
      <Show when={modal().type === "result"}>
        <DialogAlert
          title={modal().title}
          subtitle={modal().subtitle}
          tone={modal().tone}
          message={modal().message}
          lines={modal().lines}
          extraHints={modal().extraHints}
          footerNote={modal().pending ? "action in flight — request continues on daemon" : undefined}
        />
      </Show>
    </Show>
  );
}
