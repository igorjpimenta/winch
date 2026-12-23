import { Show } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { PaneBox } from "../atoms/PaneBox.tsx";

export function MasterDetail(props: {
  wide: boolean;
  overlay: boolean;
  focus: string;
  listTitle?: string;
  listMeta?: string;
  detailTitle?: string;
  detailMeta?: string;
  listAccent?: string;
  detailAccent?: string;
  renderList: () => any;
  renderDetail: () => any;
}) {
  const dimensions = useTerminalDimensions();
  const listPaneWidth = () => Math.max(36, Math.floor((dimensions().width ?? 100) * 0.46) + 2);
  return (
    <Show
      when={props.wide}
      fallback={
        <Show
          when={props.overlay}
          fallback={
            <PaneBox focused={true} flexGrow={1} title={props.listTitle} titleRight={props.listMeta} titleAccent={props.listAccent}>
              {props.renderList()}
            </PaneBox>
          }
        >
          <PaneBox focused={true} flexGrow={1} title={props.detailTitle} titleRight={props.detailMeta} titleAccent={props.detailAccent}>
            {props.renderDetail()}
          </PaneBox>
        </Show>
      }
    >
      <box flexDirection="row" flexGrow={1} width="100%" gap={1}>
        <PaneBox width={listPaneWidth()} focused={props.focus === "list"} title={props.listTitle} titleRight={props.listMeta} titleAccent={props.listAccent}>
          {props.renderList()}
        </PaneBox>
        <PaneBox flexGrow={1} focused={props.focus === "detail"} title={props.detailTitle} titleRight={props.detailMeta} titleAccent={props.detailAccent}>
          {props.renderDetail()}
        </PaneBox>
      </box>
    </Show>
  );
}
