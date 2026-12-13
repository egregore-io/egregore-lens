import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { EmptyState } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { PROJECTS_CENTER_TITLE, projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";

export function WorkspaceLanding() {
  const navigation = useNavigationOptional();
  return (
    <div className="u-center u-h-full">
      <EmptyState title="Projects" body="Choose a project to see its agents, tasks and files.">
        {navigation && <Button onClick={() => navigation.to(projectsDashboardViewRef(null))}>
          Open {PROJECTS_CENTER_TITLE}
        </Button>}
      </EmptyState>
    </div>
  );
}
