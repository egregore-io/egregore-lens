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
          className={`flex h-5 items-center gap-1 rounded px-1.5 text-[10px] hover:bg-muted focus:outline-none focus-visible:ring-1 focus-visible:ring-border/70 ${
            isRaw
              ? "bg-secondary text-foreground"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          <Code2 className="size-3" />
          <span>{isRaw ? "Raw" : "View"}</span>
          <ChevronDown className="size-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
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
