import { useEffect } from "react";
import { ChevronDown, Layers } from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import type { ChatProjectScopeAction } from "@/ui/workbench/contracts";
import { useChatContract } from "../chatContractContext";
import { useBackToText, useComposerControls, useComposerFrame } from "./composerFrame";
import { useComposerHost } from "./composerHost";
import {
  ProjectScopeMenuRows,
  projectScopeLabel,
  projectScopeTitle,
  useProjectChoices,
} from "./projectScope";

// ProjectScopeBar — quiet bottom row inside the composer shell with the
// project picker of THIS pane's session (composer.projectScope).
//
// every session host shows this picker. A narrow host whose composer
// has a More menu folds the picker into that menu instead of this row.

/** True while the picker lives in the composer's More menu instead. */
function useProjectPickerFolded(): boolean {
  const host = useComposerHost();
  return Boolean(host && host.foldLevel >= 1 && host.overflowMounted);
}

/** The project picker chip, for a scope row. Null while folded into More. */
export function ProjectScopeChip({ scope }: { scope: ChatProjectScopeAction }) {
  const folded = useProjectPickerFolded();
  const framed = useComposerFrame() !== null;
  const choices = useProjectChoices(scope);
  const back = useBackToText();
  // In a small chat the plus menu opens it.
  const held = useComposerControls()?.project;
  const { load } = choices;
  useEffect(() => { if (held?.open) void load(); }, [held?.open, load]);
  if (folded) return null;
  const label = projectScopeLabel(scope, choices.choices);
  const disabled = Boolean(scope.disabledReason);
  return (
    <DropdownMenu open={held?.open} onOpenChange={(open) => { if (held) held.setOpen(open); else if (open) void load(); }}>
      {/* A disabled picker never opens: the reason is its whole content. */}
      <DropdownMenuTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={disabled}
          className="lens-composer-scope-chip lens-composer-chip"
          data-scoped={scope.current ? "true" : "false"}
          data-testid="composer-project-picker"
          title={projectScopeTitle(scope, label)}
        >
          <Layers className="lens-composer-scope-icon" aria-hidden />
          <span className="lens-composer-scope-label">{label}</span>
          <ChevronDown className="lens-composer-icon-sm u-shrink-0" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className={framed ? "lens-composer-scope-menu lens-composer-pop" : "lens-composer-scope-menu"} {...back}>
        <ProjectScopeMenuRows scope={scope} choices={choices} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A scope row holding only the picker (hosts with no working folder row). */
export function ProjectScopeBar() {
  const scope = useChatContract().core.composer.projectScope;
  const folded = useProjectPickerFolded();
  if (!scope || folded) return null;
  return (
    <div className="lens-composer-scope-bar u-row">
      <ProjectScopeChip scope={scope} />
    </div>
  );
}
