import { ChevronDown, Code2 } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";

export function RawViewMenu({
  isRaw,
  onRawChange,
}: {
  isRaw: boolean;
  onRawChange: (raw: boolean) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          title="Choose tool payload view"
          aria-pressed={isRaw}
          variant="ghost"
          size="xs"
          className="lens-tool-rawmenu-trigger"
          data-active={isRaw ? "true" : "false"}
        >
          <Code2 className="lens-tool-icon-sm" />
          <span>{isRaw ? "Raw" : "View"}</span>
          <ChevronDown className="lens-tool-icon-sm lens-tool-rawmenu-caret" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="lens-tool-rawmenu-content">
        <DropdownMenuItem onSelect={() => onRawChange(false)}>
          Formatted output
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onRawChange(true)}>
          View raw request
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
