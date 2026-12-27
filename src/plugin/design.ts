/**
 * Explicit named re-exports of stable Lens design primitives, overlays, frames,
 * forms, and UI utilities for `@lens/plugin`.
 *
 * Never use `export *` here so internal design refactors cannot silently change
 * the public plugin surface.
 */

export { Button, Input, Select, Textarea } from "@/ui/design/primitives/controls";
export { IconButton } from "@/ui/design/primitives/controls/IconButton";

export {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives/overlays";

export { ConfirmDialog, ModalDialog } from "@/ui/design/patterns/frames";
export { FormField } from "@/ui/design/patterns/forms";
export { StatusBadge } from "@/ui/design/patterns";
export type { StatusBadgeTone } from "@/ui/design/patterns";
export { DockEditor } from "@/ui/design/patterns/navigation/DockEditor";

export { ProjectLandscape } from "@/ui/design/ProjectLandscape";
export { ThemeScope, useThemeScopeProps } from "@/ui/design/ThemeScope";
export {
  ProjectWidgetManagerContext,
  useProjectWidgetSlots,
} from "@/ui/design/primitives/projectWidgetSlots";

export { isImeComposing, shouldSubmitComposerKey } from "@/ui/design/utils/composerKeys";
export { usePhoneLayout } from "@/ui/design/utils/phonePeek";
export { useOnScreen } from "@/ui/design/utils/useOnScreen";
