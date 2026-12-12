import type { ReactElement } from "react";
import { useReferenceScope } from "@/ui/features/references/ReferenceScope";
import { ReferencePeek } from "@/ui/features/references/chips/ReferencePeek";

/** Use the same project-authorized, bounded preview as a file chip, but
 * retain this tree's own open destination (including its current pane). */
export function FileRowPeek({ path, projectId, onOpen, children }: {
  path: string;
  projectId?: string | null;
  onOpen: () => void;
  children: ReactElement;
}) {
  const ambient = useReferenceScope();
  const scope = projectId === undefined ? ambient?.projectId : projectId;
  return (
    <ReferencePeek
      key={JSON.stringify([path, scope])}
      anchor="row"
      target={{ kind: "file", path, projectId: scope }}
      actions={{ open: onOpen }}
      label={`${path} preview`}
    >
      {children}
    </ReferencePeek>
  );
}
