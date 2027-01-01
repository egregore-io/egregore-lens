import { CopyWord } from "@/ui/design/motion/CopyWords";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
} from "react";
import { toast } from "@/stores/toasts";
import { useTableColumns } from "./tableColumns";

type ChatMarkdownTableProps = ComponentProps<"table"> & {
  node?: unknown;
  /** Another look for the box; the table then scrolls in one of its own, and Copy stands still. */
  box?: { className: string; scrollClassName: string };
};

/* Markdown tables in the transcript are copyable (Operator) — the hover chip
 * serializes the RENDERED table back to a pipe-delimited markdown table,
 * so it pastes cleanly into docs, issues, and other chats. */
export function ChatMarkdownTable(props: ChatMarkdownTableProps) {
  const { children, node, box, ...tableProps } = props;
  void node;

  const tableRef = useRef<HTMLTableElement>(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  const copyTable = async () => {
    try {
      const markdown = tableToMarkdown(tableRef.current);
      await navigator.clipboard.writeText(markdown);
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1300);
    } catch (error) {
      toast({ kind: "error", message: `Could not copy table. ${String(error)}` });
    }
  };

  const { show, grips, columns, tableStyle } = useTableColumns(tableRef, !box);

  return (
    <div
      className={box ? `lens-chat-table ${box.className}` : "lens-chat-table"}
      onPointerEnter={show}
      onFocus={show}
    >
      <button
        className="lens-chat-table__copy"
        onClick={() => void copyTable()}
        type="button"
      >
        <CopyWord copied={copied} />
      </button>
      <div className={box?.scrollClassName ?? "lens-chat-table__scroll"} {...(box && { tabIndex: 0, role: "group", "aria-label": "Table" })}>
        <table ref={tableRef} {...tableProps} style={{ ...tableProps.style, ...tableStyle }} data-sized={tableStyle ? "" : undefined}>
          {columns}
          {children}
        </table>
      </div>
      {grips}
    </div>
  );
}

function tableToMarkdown(table: HTMLTableElement | null): string {
  if (!table) return "";
  const rows = [...table.querySelectorAll("tr")].map((tr) =>
    [...tr.querySelectorAll("th, td")].map((cell) =>
      (cell.textContent ?? "").trim().replace(/\|/g, "\\|"),
    ),
  );
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const pad = (row: string[]) =>
    [...row, ...Array<string>(width - row.length).fill("")];
  const line = (row: string[]) => `| ${pad(row).join(" | ")} |`;
  const headerCells = table.querySelector("thead tr")
    ? rows[0]!
    : Array<string>(width).fill("");
  const bodyRows = table.querySelector("thead tr") ? rows.slice(1) : rows;
  return [
    line(headerCells),
    line(Array<string>(width).fill("---")),
    ...bodyRows.map(line),
  ].join("\n");
}
