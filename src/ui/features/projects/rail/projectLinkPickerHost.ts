// The project bar's Fleet + (T-33, v27 link picker): one chooser for an
// agent, a channel or an agent session. Agents and channels belong to the
// provider (the Nexus plugin draws and links them); the host adds what only
// it knows: the native Lens agent sessions it can link without moving them,
// and which other projects already hold each item ("also in …").
import { createContext, useContext } from "react";

export type ProjectLinkPickerSession = Readonly<{
  id: string;
  title: string;
  /** e.g. "running" or "2h ago". */
  detail: string;
  running: boolean;
  /** Already in this project: its own session, or already linked. */
  linked: boolean;
  /** Why it is disabled when `linked`: "In this project" or "Linked". */
  linkedLabel?: string;
  /** Other projects it belongs to (home first). */
  alsoIn: readonly string[];
}>;

export type ProjectLinkPickerHost = Readonly<{
  projectId: string;
  projectName: string;
  sessions: readonly ProjectLinkPickerSession[];
  /** Links a session to this project; resolves to the notice to show. */
  linkSession(sessionId: string): Promise<Readonly<{ ok: boolean; text: string }>>;
  /** Other projects holding the same link (kind, source, target). */
  alsoIn(kind: string, source: string | null, targetId: string): readonly string[];
}>;

export const ProjectLinkPickerHostContext = createContext<ProjectLinkPickerHost | null>(null);

export function useProjectLinkPickerHost(): ProjectLinkPickerHost | null {
  return useContext(ProjectLinkPickerHostContext);
}

/** "also in Nexus, Lens" (empty when it is in no other project). */
export function alsoInText(names: readonly string[]): string {
  return names.length ? `also in ${names.join(", ")}` : "";
}

export const LINK_PICKER_FOOT = "Linking does not move an agent session. It can belong to more than one project.";
