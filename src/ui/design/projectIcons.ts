import {
  Box,
  PenTool,
  Cloud,
  Globe,
  Layers,
  FlaskConical,
  Code2,
  Database,
  Folder,
  Gamepad2,
  MoreHorizontal,
  Network,
  SquareTerminal,
  type LucideIcon,
} from "lucide-react";

export const PROJECT_ICONS: Array<{
  label: string;
  value: string;
  Icon: LucideIcon;
}> = [
  { label: "Folder", value: "folder", Icon: Folder },
  { label: "Code", value: "code", Icon: Code2 },
  { label: "Database", value: "database", Icon: Database },
  { label: "Cloud", value: "cloud", Icon: Cloud },
  { label: "Terminal", value: "terminal", Icon: SquareTerminal },
  { label: "Network", value: "network", Icon: Network },
  { label: "Game", value: "game", Icon: Gamepad2 },
  { label: "Package", value: "package", Icon: Box },
  { label: "Website", value: "website", Icon: Globe },
  { label: "Layers", value: "layers", Icon: Layers },
  { label: "Research", value: "research", Icon: FlaskConical },
  { label: "Design", value: "design", Icon: PenTool },
];

export function projectIconForValue(value?: string | null): LucideIcon {
  // Keep the saved mark for older projects without offering a menu glyph as a new identity.
  if (value === "more") return MoreHorizontal;
  return PROJECT_ICONS.find((item) => item.value === value)?.Icon ?? Folder;
}
