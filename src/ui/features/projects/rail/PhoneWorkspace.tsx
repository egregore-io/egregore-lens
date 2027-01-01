import type { DockItem } from "./WorkspaceDock";
import type { ReactNode } from "react";
import { Plus, type LucideIcon } from "lucide-react";
import { PhoneCut, PhoneGroup, PhoneRow } from "@/ui/design/patterns/phone";

export type PhoneWorkspacePlace = { name: string; Icon: LucideIcon; active?: boolean; open(): void };

/** Every page of Lens as a list, in the left drawer. */
export function PhonePlaceRows({ places }: { places: readonly PhoneWorkspacePlace[] }) {
  return (
    <nav className="lens-ws-places" aria-label="Pages">
      {places.map(({ name, Icon, active, open }) => (
        <PhoneRow key={name} className="phone-workspace-row" lead={<Icon aria-hidden="true" />} title={name}
          aria-current={active ? "page" : undefined} onPress={open} />
      ))}
    </nav>
  );
}

export function PhoneProjectRows({ projects, Icon, create }: {
  projects: { items: readonly { id: string; name: string }[]; activeId: string | null; loading?: boolean; open(id: string): void };
  Icon: DockItem["Icon"];
  create(): void;
}) {
  return (
    <section aria-label="Projects">
      <PhoneGroup title="Projects" count={projects.loading ? undefined : projects.items.length}
        tools={<button type="button" aria-label="New project" onClick={create}><Plus aria-hidden="true" /></button>} />
      <PhoneCut items={projects.items} keep={({ id }) => id === projects.activeId}>{({ id, name }) => (
        <PhoneRow key={id} className="phone-workspace-row" lead={<Icon aria-hidden="true" />} title={name}
          aria-current={id === projects.activeId ? "page" : undefined} onPress={() => projects.open(id)} />
      )}</PhoneCut>
      {!projects.items.length && !projects.loading && <p className="lens-phone-none">No projects yet.</p>}
    </section>
  );
}

/** A part of the Workspace on the phone. It is always open: folding a few lines saves nothing. */
export function PhoneWorkspacePart({ title, count, children }: { title: string; count: number | null; children: ReactNode }) {
  return <section aria-label={title}><PhoneGroup title={title} count={count ?? undefined} />{children}</section>;
}
