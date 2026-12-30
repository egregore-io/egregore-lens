import { createContext, useContext, useEffect, useState } from "react";
import { getProject, openFileInApp, readWorkspaceFile } from "@/ui/extensions/host";

/** The project whose code the page speaks of. */
export const CodeProject = createContext<string | null>(null);

/** Opens a file of the repository, or null when it is not on this computer. */
export function useOpenFile(file: string | null): (() => void) | null {
  const project = useContext(CodeProject), [path, setPath] = useState<string | null>(null);
  useEffect(() => {
    setPath(null);
    if (!project || !file) return;
    let on = true;
    void (async () => {
      const { resources } = await getProject(project);
      for (const folder of resources) {
        if (!folder.path) continue;
        const whole = `${folder.path.replace(/[\\/]+$/, "")}/${file}`;
        if (await readWorkspaceFile(whole, null, 1).then(() => true, () => false)) { if (on) setPath(whole); return; }
      }
    })().catch(() => {});
    return () => { on = false; };
  }, [project, file]);
  return path ? () => openFileInApp(path) : null;
}
