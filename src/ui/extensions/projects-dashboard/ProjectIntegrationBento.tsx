import { ArrowUpRight, ChevronDown } from "lucide-react";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  ProjectIntegrationOpenInput,
  ProjectIntegrationOpenTarget,
  ProjectIntegrationRuntimeLink,
  ProjectRuntimeLinkActions,
} from "@/ports";
import { PanelSurface, SectionHeader, SectionHeaderCount } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { ProjectWidgetHeaderContext, useProjectWidgetSlots } from "@/ui/design/primitives/projectWidgetSlots";
import type { ProjectDependencyState } from "./projectDependencyState";
import { RegionErrorBoundary } from "@/ui/workbench/layout/RegionErrorBoundary";

export type ProjectIntegrationBentoProps = {
  state: ProjectDependencyState;
  expanded: boolean;
  projectId: string;
  projectName?: string;
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[];
  selectedId: string | null;
  /**
   * How `selectedId` is read: an item id the provider owns (default), or a
   * runtime link id that must belong to `projectId` before open is called.
   */
  selection?: "item" | "runtime-link";
  /** Forwarded only when the contribution declares `runtimeLinkWrite`. */
  runtimeLinkActions?: ProjectRuntimeLinkActions;
  onSelect(id: string): void;
  /**
   * The host's expand and collapse. Absent: the host's layout fixes the
   * form (the Overview's widget slots give the Action Board the main area
   * and Agents and channels the rail): the title is the section's heading,
   * there is no expand control and Escape is left to the content.
   */
  onToggle?(): void;
  /** Host controls at the end of the header (the Overview's edit mode: remove). */
  headerEnd?: ReactNode;
  /** Host-drawn content at the very top of the body, above the integration (the Overview's Actionables). */
  bodyTop?: ReactNode;
  onNavigate(target: ProjectIntegrationOpenTarget): void;
  /**
   * The project page's own place for this integration (its tab). When given,
   * "Go to" calls it with the selection instead of opening the provider's
   * surface, so the page never navigates away.
   */
  onGoTo?(selectedId: string | null): void;
};

function projectOpenInput(
  selection: "item" | "runtime-link",
  projectId: string,
  selectedId: string | null,
  runtimeLinks: readonly ProjectIntegrationRuntimeLink[],
): ProjectIntegrationOpenInput | null {
  if (
    selection === "runtime-link" &&
    selectedId !== null &&
    !runtimeLinks.some((link) => link.id === selectedId)
  ) {
    return null;
  }
  return { projectId, selectedId, runtimeLinks };
}

export function ProjectIntegrationBento({
  state,
  expanded,
  projectId,
  projectName,
  runtimeLinks,
  selectedId,
  selection = "item",
  runtimeLinkActions,
  onSelect,
  onToggle,
  onNavigate,
  onGoTo,
  headerEnd,
  bodyTop,
}: ProjectIntegrationBentoProps) {
  const { projectManager } = useProjectWidgetSlots();
  const expandRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  const [headerSlot, setHeaderSlot] = useState<HTMLSpanElement | null>(null);
  // Only this project's links reach the provider, for display and for open.
  const projectLinks = useMemo(
    () => runtimeLinks.filter((link) => link.project_id === projectId),
    [projectId, runtimeLinks],
  );
  const openInput = projectOpenInput(selection, projectId, selectedId, projectLinks);
  // Selecting a runtime link row opens it at once, but only as a side target
  // the host opened or refocused: a row never moves the dashboard out of the
  // centre. `null` means the host refused and already reported it.
  const select = (id: string) => {
    onSelect(id);
    if (selection !== "runtime-link" || state.status !== "ready") return;
    const input = projectOpenInput(selection, projectId, id, projectLinks);
    if (input && id) state.contract.open(input);
  };
  const writer =
    state.status === "ready" && state.contract.runtimeLinkWrite
      ? runtimeLinkActions
      : undefined;
  const title =
    state.status === "ready"
      ? state.contract.title
      : state.pluginId === "lens.nexus"
        ? "Agents and channels"
        : "Action Board";

  const railOpen = !onToggle && selection === "runtime-link";
  const openLabel = `Open ${title}`;
  const goTo = () => {
    if (state.status !== "ready" || !openInput) return;
    if (onGoTo) {
      onGoTo(selectedId);
      return;
    }
    const result = state.contract.open(openInput);
    if (result && !("status" in result)) onNavigate(result);
  };

  return (
    <PanelSurface variant="flush" role={onToggle ? undefined : "region"}
      className="lens-project-integration-bento"
      data-expanded={expanded || undefined}
      data-slotted={onToggle ? undefined : "true"}
      data-status={state.status}
      data-testid="project-integration-bento"
      aria-labelledby={onToggle ? undefined : titleId}
      onKeyDown={(event) => {
        // An Escape the content already handled (its open task, a picker) is not ours.
        if (onToggle && event.key === "Escape" && expanded && !event.defaultPrevented) {
          event.preventDefault();
          expandRef.current?.focus();
          onToggle();
        }
      }}
    >
      <SectionHeader as="header" className={onToggle ? "lens-project-integration-header" : "lens-projects-widget-head"}>
        {onToggle ? (
          <Button variant="quiet" size="sm"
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
          </Button>
        ) : (
          <SectionHeaderCount variant="widget" className="lens-project-integration-label" count={null}
            titleAs="h2" titleClassName="lens-projects-widget-title" title={<span id={titleId} title={title}>{title}</span>} />
        )}
        {state.status === "ready" && state.contract.HeaderControls ? (
          <RegionErrorBoundary label={`${title} controls`} resetKey={projectId}>
            <state.contract.HeaderControls
              projectId={projectId}
              projectName={projectName}
              mode={expanded ? "expanded" : "summary"}
              {...(onGoTo ? { openProjectView: () => onGoTo(null) } : {})}
            />
          </RegionErrorBoundary>
        ) : null}
        {selection === "runtime-link" && state.status === "ready" && <div className="lens-project-integration-controls-slot" ref={setHeaderSlot} />}
        {state.status === "ready" && (railOpen ? (
          <Button
            variant="quiet"
            size="icon-xs"
            aria-label={openLabel}
            title={openLabel}
            disabled={openInput === null}
            onClick={goTo}
          >
            <ArrowUpRight aria-hidden="true" className="lens-projects-button-icon" />
          </Button>
        ) : (
          <Button variant="quiet" size="xs"
            type="button"
            className="lens-project-integration-goto"
            aria-label={state.contract.goToLabel}
            title={state.contract.goToLabel}
            disabled={openInput === null}
            onClick={goTo}
          >
            <span className="lens-project-integration-goto-label" data-short={state.contract.goToShortLabel ? "true" : undefined}>
              {state.contract.goToShortLabel ?? state.contract.goToLabel}
            </span>
            <ArrowUpRight aria-hidden="true" />
          </Button>
        ))}
        {headerEnd}
      </SectionHeader>
      <div className="lens-project-integration-body">
        {state.status === "ready" ? bodyTop ?? null : null}
        {state.status === "ready" ? (
          <RegionErrorBoundary
            label={`${title} integration`}
            resetKey={`${projectId}:${selectedId ?? ""}:${expanded}`}
          >
            <ProjectWidgetHeaderContext.Provider value={selection === "runtime-link" ? headerSlot : undefined}>
              <state.contract.Render
                mode={expanded ? "expanded" : "summary"}
                projectId={projectId}
                runtimeLinks={projectLinks}
                selectedId={selectedId}
                onSelect={select}
                {...(writer ? { runtimeLinkActions: writer } : {})}
              />
            </ProjectWidgetHeaderContext.Provider>
          </RegionErrorBoundary>
        ) : (
          <>
            <DependencyState state={state} />
            {projectManager?.status}
          </>
        )}
      </div>
    </PanelSurface>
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
    return <ReducedState pending copy={`Activating ${state.pluginId}…`} action={null} />;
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
  pending = false,
  copy,
  action,
  alert = false,
}: {
  pending?: boolean;
  copy: string;
  action: { label: string; run: () => void } | null;
  alert?: boolean;
}) {
  return (
    <div data-lens-opening-pending={pending ? "" : undefined} className="lens-project-integration-reduced" role={alert ? "alert" : undefined}>
      <span>{copy}</span>
      {action && (
        <Button variant="quiet" size="sm" type="button" onClick={action.run}>
          {action.label}
        </Button>
      )}
    </div>
  );
}
