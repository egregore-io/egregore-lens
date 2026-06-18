import "./app-pages.css";
import { useState, type ReactNode } from "react";
import { ArrowLeft, Archive, FileSearch, FlaskConical, Palette } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/ui/design/primitives";
import { useSettings } from "@/stores/workbench/appChrome";
import { headerOffsetClassName } from "@/ui/workbench/contracts";
import { AppearancePage } from "./settings/AppearancePage";
import { ArchivedChatsPage } from "./settings/ArchivedChatsPage";
import { ContextExplorerSettingsPage, ExperimentalPage } from "./settings/SettingsPanels";

type SettingsSection = "appearance" | "context" | "archived" | "experimental";

export function SettingsPage() {
  const [section, setSection] = useState<SettingsSection>("appearance");

  return (
    <div className="lens-settings-page lens-page-root">
      <SettingsNavigation section={section} setSection={setSection} />

      <main className="lens-settings-main u-min-w-0 u-flex-1 u-scroll-y">
        <SettingsContent section={section} />
      </main>
    </div>
  );
}

export function SettingsRailPane() {
  const [section, setSection] = useSettingsSection();

  return (
    <div
      className={cn(
        "lens-settings-page",
        headerOffsetClassName(),
        "lens-page-root",
      )}
      style={{ height: "100%" }}
    >
      <SettingsNavigation section={section} setSection={setSection} />
    </div>
  );
}

export function SettingsContentPane() {
  const [section] = useSettingsSection();
  return (
    <div
      className={cn(
        "lens-settings-page",
        headerOffsetClassName(),
        "lens-page-root",
      )}
      style={{ height: "100%" }}
    >
      <main className="lens-settings-main u-min-w-0 u-flex-1 u-scroll-y">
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
    <aside className="lens-settings-sidebar lens-settings-sidebar-inner">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={closeSettings}
        className="lens-settings-back"
        style={{ marginBottom: "var(--lens-space-5)" }}
      >
        <ArrowLeft style={{ width: 16, height: 16 }} />
        <span>Back to app</span>
      </Button>

      <nav className="lens-settings-nav">
        <SettingsNavItem
          active={section === "appearance"}
          icon={<Palette style={{ width: 16, height: 16 }} />}
          label="Appearance"
          testid="settings-nav-appearance"
          onClick={() => setSection("appearance")}
        />
        <SettingsNavItem
          active={section === "context"}
          icon={<FileSearch style={{ width: 16, height: 16 }} />}
          label="Context Explorer"
          onClick={() => setSection("context")}
        />
        <SettingsNavItem
          active={section === "archived"}
          icon={<Archive style={{ width: 16, height: 16 }} />}
          label="Archived chats"
          onClick={() => setSection("archived")}
        />
        <SettingsNavItem
          active={section === "experimental"}
          icon={<FlaskConical style={{ width: 16, height: 16 }} />}
          label="Experimental"
          onClick={() => setSection("experimental")}
        />
      </nav>
    </aside>
  );
}

function SettingsContent({ section }: { section: SettingsSection }) {
  return (
    <div className="lens-settings-content" style={{ marginInline: "auto", width: "100%", paddingInline: 0, paddingBottom: "5rem", paddingTop: "4rem" }}>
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
  testid,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  testid?: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      data-active={active ? "true" : "false"}
      data-testid={testid}
      className="lens-settings-nav-item"
    >
      {icon}
      <span>{label}</span>
    </Button>
  );
}
