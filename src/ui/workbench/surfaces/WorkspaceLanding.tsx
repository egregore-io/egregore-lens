import { useSyncExternalStore } from "react";
import {
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "@/ui/extensions/host";
import { useProjectDependency } from "@/ui/extensions/projects-dashboard/useProjectDependency";
import { useFirstChat } from "./firstChat";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { EmptyState } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { PROJECTS_CENTER_TITLE, projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";

export function WorkspaceLanding() {
  const navigation = useNavigationOptional();
  const FirstChat = useFirstChat();
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const nexus = useProjectDependency(listRegisteredProjectIntegrations(), "nexus");
  if (FirstChat) return <FirstChat />;
  // A lazy Nexus entry registers the greeting during activation. Projects
  // is a fallback for an unavailable entry, never a loader for that import.
  if (nexus.status === "activating") return <div data-lens-opening-pending="" className="u-h-full" />;
  return (
    <div data-lens-opening-ready="" className="u-center u-h-full">
      <EmptyState title="Projects" body="Choose a project to see its agents, tasks and files.">
        {navigation && <Button onClick={() => navigation.to(projectsDashboardViewRef(null))}>
          Open {PROJECTS_CENTER_TITLE}
        </Button>}
      </EmptyState>
    </div>
  );
}
