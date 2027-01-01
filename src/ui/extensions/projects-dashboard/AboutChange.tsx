import { ChevronRight, GitMerge } from "lucide-react";
import { openChangeAnywhere } from "@/plugin/changeOpenDoor";
import { requestPluginSurfaceOpen } from "@/plugin/registerManifestPlugins";
import type { NeedsYouItem } from "@/runtime/types/projects";
import { Button } from "@/ui/design/primitives";
import { registeredExtensionIsDisabled } from "@/ui/extensions/host";
import {
  findChangeUriInText,
  parseChangeUri,
  type ChangeLinkTarget,
} from "@/ui/features/projects/changeUri";

/** Find the change a Needs-you request or decision points to. None while Change Management is off: nothing could open it. */
export function linkedChangeOf(input: {
  item?: NeedsYouItem | null;
  text?: string | null;
}): ChangeLinkTarget | null {
  if (registeredExtensionIsDisabled("lens.activity")) return null;
  const { item, text } = input;
  for (const link of [item?.link, item?.action?.link, item?.conversation?.link]) {
    const parsed = parseChangeUri(link);
    if (parsed) return parsed;
  }
  for (const prose of [text, item?.decision?.context, item?.detail]) {
    const found = findChangeUriInText(prose);
    if (found) return found;
  }
  return null;
}

/** Human-readable label for a linked change without internal project or repo IDs. */
export function changeLinkLabel(target: ChangeLinkTarget): string {
  return target.kind === "branch" ? target.target : `Change ${target.target.slice(0, 8)}`;
}

/** Open the linked change tab via the registered plugin door or host surface request. */
export function openLinkedChange(target: ChangeLinkTarget, onOpened?: () => void): boolean {
  const opened =
    openChangeAnywhere(target) ||
    requestPluginSurfaceOpen(
      "lens.activity",
      "change-detail",
      {
        projectId: target.projectId,
        repoId: target.repoId,
        ...(target.kind === "branch" ? { branch: target.target } : { oid: target.target }),
      },
      target.kind === "branch" ? target.target : target.target.slice(0, 8),
    );
  if (opened) onOpened?.();
  return opened;
}

/** The change a Needs-you card or phone row is about; opens it in one press. */
export function AboutChange({
  target,
  size = "sm",
  onOpened,
}: {
  target: ChangeLinkTarget;
  size?: "xs" | "sm";
  onOpened?: () => void;
}) {
  const label = changeLinkLabel(target);
  return (
    <Button
      variant="ghost"
      size={size}
      title="Open this change"
      aria-label={`Open change: ${label}`}
      onClick={() => openLinkedChange(target, onOpened)}
    >
      <GitMerge aria-hidden="true" />
      <span>{label}</span>
      <ChevronRight aria-hidden="true" />
    </Button>
  );
}
