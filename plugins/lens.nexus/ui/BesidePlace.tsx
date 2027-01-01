import type { AriaAttributes, ComponentType, ReactNode } from "react";
import { useNamedProject } from "@/stores/projects/namedProject";
import { Picture } from "@/ui/theme-views/Picture";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import type { AgentBriefSubview } from "./agentBriefModel";

/** `Now` is what goes on, `Part` the opened section. `Files` and `Helpers` are the latest three. */
const PARTS = namedParts("Back", "Face", "Identity", "Actions", "Now", "Part", "Files", "Helpers");
export type BesideParts = Record<keyof typeof PARTS, ReactNode>;

/** The picture of the project, the same as on the Projects page. Without a project the sky of the agents. */
function Place({ of }: { of: string | null }) {
  const project = useNamedProject(of);
  return project ? <Picture kind="project" index={project.cover} /> : <Picture kind="backdrop" name="agents" calm />;
}
const COMPONENTS = { ...PARTS, Place };
export type BesideOffer = typeof COMPONENTS;

export type BesideView = Readonly<{
  /** Of the agent. */
  name: string;
  project: string | null;
  /** The numbers are from before the connection broke. */
  stale: boolean;
  /** Which section is open. Null: what goes on now. */
  opened: AgentBriefSubview;
  open(section: AgentBriefSubview): void;
  sections: readonly Readonly<{ id: AgentBriefSubview; label: string; Icon: ComponentType<Pick<AriaAttributes, "aria-hidden">>; count: number; attention: boolean; startsGroup: boolean }>[];
  files: number;
  helpers: number;
}>;

/** What stands beside a chat. On the phone it is a page, the same in every theme. */
export function BesidePlace({ given, parts, children }: { given: BesideView; parts: BesideParts; children: ReactNode }) {
  if (usePhoneLayout()) return <>{children}</>;
  return <ThemeView place="chat.beside" given={given} components={COMPONENTS} parts={parts}>{children}</ThemeView>;
}
