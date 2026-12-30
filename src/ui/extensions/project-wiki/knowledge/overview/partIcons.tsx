import { AlarmClock, AppWindow, Aperture, Archive, BookOpen, Bot, Cable, ConciergeBell, DoorOpen, Ear, Fingerprint, Hammer, Languages, Layers, Library, ListChecks, ListOrdered, MailCheck, Megaphone, Monitor, NotebookPen, PhoneCall, Plug, Puzzle, Repeat1, Signpost, Smartphone, SquareTerminal, Stamp, Vault, Waypoints, Wrench } from "lucide-react";
import { HarnessIcon } from "@/ui/extensions/host";

const ICONS: Readonly<Record<string, typeof Bot>> = {
  lens: Aperture, window: AppWindow, list: ListChecks, main: Layers, key: Stamp, host: Wrench, python: Hammer, line: Cable, sock: ConciergeBell, lanes: ListOrdered, pass: MailCheck, wal: NotebookPen, live: Ear, db: Archive,
  check: Fingerprint, once: Repeat1, store: Vault, route: Signpost, hub: Megaphone, pact: Library, plugins: Puzzle, jobs: AlarmClock, acp: Plug, adapter: Languages, program: Bot, mux: SquareTerminal, server: PhoneCall, reader: BookOpen,
  gateway: DoorOpen, relay: Waypoints, phone: Smartphone, far: Monitor,
};
/** The mark of an agent program beside its name. Its own label would only say the name twice. */
export const ProgramIcon = ({ of, size = 18 }: { of: string; size?: number }) => <span className="kbo-program" aria-hidden="true"><HarnessIcon harness={of} size={size} /></span>;
/** The agent shows the mark of its program, every other part its own. */
export function PartIcon({ of, agent, size = 20 }: { of: string; agent: string; size?: number }) {
  if (of === "program") return <ProgramIcon of={agent} size={size} />;
  const Icon = ICONS[of];
  return <Icon size={size} strokeWidth={1.5} aria-hidden="true" />;
}
