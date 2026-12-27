/**
 * Door for the Workspace of the left rail. The rail owns the headings, which
 * groups stand there, the search on top and how many rows a long group shows.
 * A plugin that fills the Workspace knows its rows, and draws them in groups:
 *
 *   const arrangement = useWorkspaceArrangement();
 *   if (arrangement?.shows("channels"))
 *     return <WorkspaceGroup id="channels" title="Channels">...</WorkspaceGroup>;
 *
 * Without an arrangement the plugin is somewhere else and draws as before.
 */
import { createContext, useContext, type ComponentType, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export type WorkspaceGroupAction = Readonly<{
  id: string;
  label: string;
  Icon: LucideIcon;
  /** It is in use, so it stays in sight. */
  on?: boolean;
  disabled?: boolean;
  run(): void;
}>;

export type WorkspaceGroupProps = Readonly<{
  id: string;
  title: string;
  /** How many there are, and how many are drawn: the rest waits behind "n more". */
  total?: number;
  shown?: number;
  /** After "n more", such as "pinned". */
  word?: string;
  actions?: readonly WorkspaceGroupAction[];
  children?: ReactNode;
}>;

export type WorkspaceArrangement = Readonly<{
  /** What is searched for, in small letters. Empty: nothing. */
  query: string;
  /** Only faces: the rail is one column. */
  folded: boolean;
  shows(id: string): boolean;
  /** How many rows a group may draw when it stands at `first` by itself. */
  room(id: string, total: number, first: number): number;
  Group: ComponentType<WorkspaceGroupProps>;
}>;

export const WorkspaceArrangementContext = createContext<WorkspaceArrangement | null>(null);
export const useWorkspaceArrangement = () => useContext(WorkspaceArrangementContext);

export function WorkspaceGroup(props: WorkspaceGroupProps) {
  const Group = useWorkspaceArrangement()?.Group;
  return Group ? <Group {...props} /> : <>{props.children}</>;
}
