import { DialogSelect } from "../ui/DialogSelect.tsx";
import type { DialogSelectEntry } from "../ui/DialogSelect.tsx";

export function CommandPalette(props: {
  query: string;
  onQueryInput: (value: string) => void;
  entries: DialogSelectEntry[];
  selectedIndex: number;
  loading?: boolean;
  errorText?: string | null;
  onRowClick?: (entry: DialogSelectEntry, index: number) => void;
}) {
  return (
    <DialogSelect
      title="Ctrl+P  Command palette"
      subtitle={`${props.entries.length} results`}
      query={props.query}
      onQueryInput={props.onQueryInput}
      placeholder="type an item ID/title, view, or action"
      entries={props.entries}
      selectedIndex={props.selectedIndex}
      loading={props.loading}
      errorText={props.errorText}
      emptyText="no matching views, actions, or items"
      onRowClick={props.onRowClick}
      size="large"
      footerHints={[
        { key: "↑↓", label: "move" },
        { key: "Enter", label: "run" },
        { key: "Esc", label: "close" },
      ]}
    />
  );
}
