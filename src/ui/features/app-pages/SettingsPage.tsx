import { useState, type ReactNode } from "react";
import { ArrowLeft, Archive, FileSearch, FlaskConical, Palette } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { useSettings } from "@/stores/workbench/appChrome";
import { AppearancePage } from "./settings/AppearancePage";
import { ArchivedChatsPage } from "./settings/ArchivedChatsPage";
import { ContextExplorerSettingsPage, ExperimentalPage } from "./settings/SettingsPanels";

type SettingsSection = "appearance" | "context" | "archived" | "experimental";

export function SettingsPage() {
  const [section, setSection] = useState<SettingsSection>("appearance");

  return (
    <div className="lens-settings-page flex min-h-0 flex-1 bg-background text-foreground">
      <SettingsNavigation section={section} setSection={setSection} />

      <main className="lens-settings-main min-w-0 flex-1 overflow-y-auto">
        <SettingsContent section={section} />
      </main>
    </div>
  );
}

export function SettingsRailPane() {
  const [section, setSection] = useSettingsSection();

  return (
    <div className="lens-settings-page lens-header-offset flex h-full min-h-0 bg-background text-foreground">
      <SettingsNavigation section={section} setSection={setSection} />
    </div>
  );
}

export function SettingsContentPane() {
  const [section] = useSettingsSection();
  return (
    <div className="lens-settings-page lens-header-offset flex h-full min-h-0 bg-background text-foreground">
      <main className="lens-settings-main min-w-0 flex-1 overflow-y-auto">
        <SettingsContent section={section} />
      </main>
    </div>
  );
}

function SettingsNavigation({
  section,
  setSection,
}: {
  section: SettingsSection;
  setSection: (section: SettingsSection) => void;
}) {
  const { closeSettings } = useSettings();

  return (
    <aside className="lens-settings-sidebar flex w-full shrink-0 flex-col border-r bg-card px-2 py-10">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={closeSettings}
        className="lens-settings-back mb-5 flex h-9 items-center gap-2 rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ArrowLeft className="size-4" />
        <span>Back to app</span>
      </Button>

      <nav className="flex flex-col gap-1">
        <SettingsNavItem
          active={section === "appearance"}
          icon={<Palette className="size-4" />}
          label="Appearance"
          onClick={() => setSection("appearance")}
        />
        <SettingsNavItem
          active={section === "context"}
          icon={<FileSearch className="size-4" />}
          label="Context Explorer"
          onClick={() => setSection("context")}
        />
        <SettingsNavItem
          active={section === "archived"}
          icon={<Archive className="size-4" />}
          label="Archived chats"
          onClick={() => setSection("archived")}
        />
        <SettingsNavItem
          active={section === "experimental"}
          icon={<FlaskConical className="size-4" />}
          label="Experimental"
          onClick={() => setSection("experimental")}
        />
      </nav>
    </aside>
  );
}

function SettingsContent({ section }: { section: SettingsSection }) {
  return (
    <div className="lens-settings-content mx-auto w-full max-w-[648px] px-0 pb-20 pt-16">
      {section === "appearance" && <AppearancePage />}
      {section === "context" && <ContextExplorerSettingsPage />}
      {section === "archived" && <ArchivedChatsPage />}
      {section === "experimental" && <ExperimentalPage />}
    </div>
  );
}

function useSettingsSection() {
  const settings = useSettings();
  return [settings.section, settings.setSection] as const;
}

function SettingsNavItem({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      data-active={active ? "true" : "false"}
      className={`lens-settings-nav-item flex h-8 items-center gap-3 rounded-md px-2 text-left text-sm ${
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
    >
      {icon}
      <span>{label}</span>
    </Button>
  );
}
