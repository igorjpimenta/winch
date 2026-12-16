import { Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { PaneBox } from "../ui/ScrollList.tsx";

export function MasterDetail(props: {
  wide: boolean;
  overlay: boolean;
  focus: string;
  renderList: () => any;
  renderDetail: () => any;
}) {
  const dimensions = useTerminalDimensions();
  const listPaneWidth = () => Math.floor((dimensions().width ?? 100) * 0.52) + 2;
  return (
    <Show
      when={props.wide}
      fallback={
        <Show
          when={props.overlay}
          fallback={
            <PaneBox focused={true} flexGrow={1}>
              {props.renderList()}
            </PaneBox>
          }
        >
          <PaneBox focused={true} flexGrow={1}>
            {props.renderDetail()}
          </PaneBox>
        </Show>
      }
    >
      <box flexDirection="row" flexGrow={1} width="100%" gap={0}>
        <PaneBox width={listPaneWidth()} focused={props.focus === "list"}>
          {props.renderList()}
        </PaneBox>
        <PaneBox flexGrow={1} focused={props.focus === "detail"}>
          {props.renderDetail()}
        </PaneBox>
      </box>
    </Show>
  );
}
