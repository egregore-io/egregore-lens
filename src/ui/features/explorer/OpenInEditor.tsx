import { useSyncExternalStore } from "react";
import { ChevronDown, SquareArrowOutUpRight } from "lucide-react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { registeredExtensionIsDisabled, registeredExtensionsRevision, subscribeRegisteredExtensions } from "@/stores/extensions/extensionHost";
import { toast } from "@/stores/toasts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/design/primitives";
import { DockBreak, PaneDock } from "@/ui/workbench/listPane/PaneDock";
import { fileExtensionForPath, getFileEditorsVersion, getFileOpenersForPath, subscribeFileEditors, type FileOpener } from "./fileEditorRegistry";

const TYPES: Record<string, string> = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".ogv": "video/ogg", ".mkv": "video/x-matroska",
  ".png": "image/png", ".apng": "image/apng", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".avif": "image/avif", ".bmp": "image/bmp", ".svg": "image/svg+xml",
};
const megabytes = (bytes: number) => `${Math.ceil(bytes / (1024 * 1024))} MB`;

/** The file as it is, whatever its size. On a phone, and where no local server runs, it comes in pieces and may end early. */
async function wholeFile({ artifacts, workspace }: Pick<LensRuntimeContract, "artifacts" | "workspace">, path: string): Promise<Blob> {
  try {
    await artifacts.registerArtifactRoot("project", path);
    const response = await fetch(await artifacts.artifactUrlForPath("project", path, path));
    if (response.ok) return await response.blob();
  } catch {
    // Read it in pieces.
  }
  return new Blob([(await workspace.readBinaryFile(path)).slice()]);
}

/** The editors of plugins that are on and can open this file. */
export function useFileOpeners(path: string): readonly FileOpener[] {
  useSyncExternalStore(subscribeFileEditors, getFileEditorsVersion, getFileEditorsVersion);
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  return getFileOpenersForPath(path).filter((opener) => !registeredExtensionIsDisabled(opener.pluginId));
}

/** In the dock of a file that is only looked at: one editor by its name, several in a list, none at all. */
export function OpenInEditor({ file, alone }: {
  file: WorkspaceFileReadResult;
  /** No other tools stand here, so it brings the dock with it. */
  alone?: string;
}) {
  const openers = useFileOpeners(file.path);
  const runtime = useLensRuntimeOptional();
  if (!runtime || !openers.length) return null;

  const name = file.path.split(/[\\/]/).pop() ?? file.path;
  const open = (opener: FileOpener) => {
    if (opener.largest !== undefined && file.size_bytes > opener.largest) {
      toast({ kind: "error", message: `${opener.title} opens files up to ${megabytes(opener.largest)}. This one has ${megabytes(file.size_bytes)}.` });
      return;
    }
    const read = async () => {
      const bytes = await wholeFile(runtime, file.path).catch(() => null);
      if (!bytes?.size) throw new Error(`${name} could not be read.`);
      if (bytes.size < file.size_bytes) throw new Error(`${name} has ${megabytes(file.size_bytes)}. Only ${megabytes(bytes.size)} of it can be read here.`);
      return new File([bytes], name, { type: TYPES[fileExtensionForPath(name) ?? ""] ?? "" });
    };
    if (!opener.open(name, read)) toast({ kind: "error", message: `Could not open ${opener.title}.` });
  };

  const [only] = openers;
  const button = openers.length === 1 ? (
    <button type="button" className="pane-dock-word" onClick={() => open(only!)}>
      <SquareArrowOutUpRight aria-hidden="true" />Open in {only!.title}
    </button>
  ) : (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="pane-dock-word">Open in<ChevronDown aria-hidden="true" /></button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {openers.map((opener) => <DropdownMenuItem key={opener.id} onSelect={() => open(opener)}>{opener.title}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return alone ? <PaneDock label={alone}>{button}</PaneDock> : <><DockBreak />{button}</>;
}
