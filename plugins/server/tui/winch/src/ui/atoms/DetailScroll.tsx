import { theme } from "../theme.ts";

export function DetailScroll(props: { children?: any }) {
  return (
    <scrollbox
      flexGrow={1}
      width="100%"
      scrollY={true}
      scrollX={false}
      scrollbarOptions={{ showArrows: false, trackOptions: { backgroundColor: theme.panel, foregroundColor: theme.border } }}
    >
      <box flexDirection="column" width="100%" gap={0}>
        {props.children}
      </box>
    </scrollbox>
  );
}
