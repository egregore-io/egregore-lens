import {
  Activity, BookOpen, ChartNoAxesColumn, CheckCircle2, Compass, Files, FileText, GitFork,
  Layers, Map as MapIcon, NotebookPen, Shield, SquareTerminal, type LucideIcon,
} from "lucide-react";
import { SECTION_DEFAULTS } from "./sections";

const sectionMarks = new Map<string, LucideIcon>([
  ["plans", MapIcon], ["specs", BookOpen], ["briefs", NotebookPen],
  ["reports", ChartNoAxesColumn], ["documents", Files], ["decisions", GitFork],
  ["rcas", Activity], ["runbooks", SquareTerminal], ["contracts", Shield],
]);
const storedNames = new Map<string, LucideIcon>([
  ["bookOpen", BookOpen], ["activity", Activity], ["compass", Compass], ["layers", Layers],
  ["term", SquareTerminal], ["shield", Shield], ["check", CheckCircle2],
]);
const defaults = new Map(SECTION_DEFAULTS.map(([id, , icon]) => [id, icon]));

/** Stored seed names predate the home artwork. Keep explicit project overrides. */
export function nerveSectionIcon(id: string, icon?: string | null): LucideIcon {
  const override = icon && icon !== defaults.get(id) ? storedNames.get(icon) : undefined;
  return override ?? sectionMarks.get(id) ?? FileText;
}
