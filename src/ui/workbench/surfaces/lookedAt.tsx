import { useMemo, type ReactNode } from "react";
import { AppWindow, BookOpen, Globe, LayoutTemplate, type LucideIcon } from "lucide-react";
import { LookedAtContext, type DockedChatContext } from "@/stores/workbench/agentReach";
import { useSurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { useWhatIsShown } from "@/ui/workbench/frame/shownHere";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { lookedAtWords, titleInFront } from "./coveredChat";

const ICONS: Partial<Record<SurfaceInstance["kind"], LucideIcon>> = { mockups: LayoutTemplate, browser: Globe, files: BookOpen, "tool-detail": BookOpen };

const oneLine = (text: string) => text.replace(/\s+/g, " ").slice(0, 300);

/** What the person is looking at beside a chat: the page the corner covers, or the window that has the whole screen. */
export function useLookedAt(surface: SurfaceInstance | null, fallbackWords?: string): DockedChatContext | null {
  const declared = useSurfaceHeaderDeclaration(surface?.id);
  const shown = useWhatIsShown(surface?.id);
  const icon = surface ? ICONS[surface.kind] ?? AppWindow : undefined;
  const words = surface ? shown?.words ?? fallbackWords ?? lookedAtWords(surface) : "";
  const title = surface ? shown?.text ?? titleInFront(surface) : "";
  const link = surface ? oneLine(shown?.text ?? (declared?.link?.trim() || titleInFront(surface))) : "";
  return useMemo(() => icon ? { icon, words, title, link } : null, [icon, link, title, words]);
}

/** The chats in here stand beside that window and know what it shows. */
export function BesideSurface({ surface, children }: { surface: SurfaceInstance | null; children: ReactNode }) {
  return <LookedAtContext.Provider value={useLookedAt(surface)}>{children}</LookedAtContext.Provider>;
}
