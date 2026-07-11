import { ArrowUpRight, ChevronDown } from "lucide-react";
import { useRef } from "react";
import type {
  ProjectIntegrationOpenTarget,
  ProjectIntegrationRuntimeLink,
} from "@/ports";
import type { ProjectDependencyState } from "./projectDependencyState";
import { RegionErrorBoundary } from "@/ui/workbench/layout/RegionErrorBoundary";

export type ProjectIntegrationBentoProps = {
  state: ProjectDependencyState;
  expanded: boolean;
  projectId: string;
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[];
  selectedId: string | null;
  onSelect(id: string): void;
  onToggle(): void;
  onNavigate(target: ProjectIntegrationOpenTarget): void;
};

export function ProjectIntegrationBento({
  state,
  expanded,
  projectId,
  runtimeLinks,
  selectedId,
  onSelect,
  onToggle,
  onNavigate,
}: ProjectIntegrationBentoProps) {
  const expandRef = useRef<HTMLButtonElement | null>(null);
  const title =
    state.status === "ready"
      ? state.contract.title
      : state.pluginId === "lens.nexus"
        ? "Project threads"
        : "Action Board";

  return (
    <section
      className="lens-project-integration-bento"
      data-expanded={expanded || undefined}
      data-status={state.status}
      data-testid="project-integration-bento"
      onKeyDown={(event) => {
        if (event.key === "Escape" && expanded) {
          event.preventDefault();
          expandRef.current?.focus();
          onToggle();
        }
      }}
    >
      <header className="lens-project-integration-header">
        <button
          ref={expandRef}
          type="button"
          className="lens-project-integration-expand"
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} ${title}`}
          onClick={onToggle}
          disabled={state.status !== "ready"}
        >
          <span>{title}</span>
          <ChevronDown aria-hidden="true" />
        </button>
        {state.status === "ready" && (
          <button
            type="button"
            className="lens-project-integration-goto"
            onClick={() =>
              onNavigate(state.contract.open({ projectId, selectedId }))
            }
          >
            {state.contract.goToLabel}
            <ArrowUpRight aria-hidden="true" />
          </button>
        )}
      </header>
      <div className="lens-project-integration-body">
        {state.status === "ready" ? (
          <RegionErrorBoundary
            label={`${title} integration`}
            resetKey={`${projectId}:${selectedId ?? ""}:${expanded}`}
          >
            <state.contract.Render
              mode={expanded ? "expanded" : "summary"}
              projectId={projectId}
              runtimeLinks={runtimeLinks}
              selectedId={selectedId}
              onSelect={onSelect}
            />
          </RegionErrorBoundary>
        ) : (
          <DependencyState state={state} />
        )}
      </div>
    </section>
  );
}

function DependencyState({ state }: { state: Exclude<ProjectDependencyState, { status: "ready" }> }) {
  if (state.status === "missing") {
    return (
      <ReducedState
        copy={`${state.pluginId} adds this view.`}
        action={state.install ? { label: "Install", run: state.install } : null}
      />
    );
  }
  if (state.status === "disabled") {
    return (
      <ReducedState
        copy={`${state.pluginId} is disabled.`}
        action={state.enable ? { label: "Enable", run: state.enable } : null}
      />
    );
  }
  if (state.status === "activating") {
    return <ReducedState copy={`Activating ${state.pluginId}…`} action={null} />;
  }
  if (state.status === "incompatible") {
    return (
      <ReducedState
        copy={`Expected ${state.expected}; found ${state.actual}.`}
        action={state.update ? { label: "Update", run: state.update } : null}
      />
    );
  }
  return (
    <ReducedState
      copy={state.message}
      action={{ label: "Retry", run: state.retry }}
      alert
    />
  );
}

function ReducedState({
  copy,
  action,
  alert = false,
}: {
  copy: string;
  action: { label: string; run: () => void } | null;
  alert?: boolean;
}) {
  return (
    <div className="lens-project-integration-reduced" role={alert ? "alert" : undefined}>
      <span>{copy}</span>
      {action && (
        <button type="button" onClick={action.run}>
          {action.label}
        </button>
      )}
    </div>
  );
}
