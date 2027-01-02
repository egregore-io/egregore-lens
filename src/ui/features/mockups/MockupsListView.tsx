import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { PhoneRow, PhoneSections } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import type { ProjectMeta } from "@/runtime/types/projects";
import type { MockupReviewState } from "./mockupApproval";
import type { MockupCatalogEntry } from "./mockupDiscovery";

export type MockupsListViewProps = Readonly<{
  projects: readonly ProjectMeta[];
  selectedProjectId: string | null;
  onSelectProject: (projectId: string) => void;
  entries: readonly MockupCatalogEntry[];
  loading: boolean;
  error: string;
  currentPath?: string | null;
  onOpenMockup: (entry: MockupCatalogEntry) => void;
  /** The tickets came without their links: what a mock-up belongs to is known when it is opened. */
  linksMissing?: boolean;
}>;

type StatusFilter = "all" | MockupReviewState;

const FILTER_TABS: readonly { id: StatusFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "in-review", label: "In review" },
  { id: "approved", label: "Approved" },
  { id: "superseded", label: "Superseded" },
];

function stateLabel(state: MockupReviewState): string {
  if (state === "approved") return "Approved";
  if (state === "superseded") return "Superseded";
  return "In review";
}

export function MockupsListView({
  projects,
  selectedProjectId,
  onSelectProject,
  entries,
  loading,
  error,
  currentPath,
  onOpenMockup,
  linksMissing = false,
}: MockupsListViewProps) {
  const phone = usePhoneLayout();
  const [filter, setFilter] = useState<StatusFilter>("all");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % FILTER_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + FILTER_TABS.length) % FILTER_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = FILTER_TABS.length - 1;
    if (nextIndex == null) return;
    event.preventDefault();
    setFilter(FILTER_TABS[nextIndex]!.id);
    tabRefs.current[nextIndex]?.focus();
  };

  const counts = useMemo(() => {
    let inReview = 0;
    let approved = 0;
    let superseded = 0;
    for (const entry of entries) {
      if (entry.state === "in-review") inReview += 1;
      else if (entry.state === "approved") approved += 1;
      else superseded += 1;
    }
    return {
      all: entries.length,
      "in-review": inReview,
      approved,
      superseded,
    } satisfies Record<StatusFilter, number>;
  }, [entries]);

  const filtered = useMemo(
    () => (filter === "all" ? entries : entries.filter((entry) => entry.state === filter)),
    [entries, filter],
  );

  return (
    <div className="mockups-list-view">
      {linksMissing && <p className="mockups-list-lean">Some approvals and tickets are not loaded in this list. Open a mock-up to see them.</p>}
      <div className="mockups-list-toolbar">
        {phone ? <PhoneSections<StatusFilter> label="Mock-up status" value={filter} onChange={setFilter} choices={FILTER_TABS.map((tab) => ({ ...tab, count: counts[tab.id] || undefined }))} />
        : <div aria-label="Mock-up status" className="mockups-list-tabs" role="tablist">
          {FILTER_TABS.map((tab, index) => (
            <button
              key={tab.id}
              aria-selected={filter === tab.id}
              className="mockups-list-tab"
              onClick={() => setFilter(tab.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              role="tab"
              tabIndex={filter === tab.id ? 0 : -1}
              type="button"
            >
              <span>{tab.label}</span>
              <span className="mockups-list-tab-count">{counts[tab.id]}</span>
            </button>
          ))}
        </div>}
        {projects.length > 1 ? (
          <select
            aria-label="Project"
            className="mockups-list-project-select"
            onChange={(event) => onSelectProject(event.target.value)}
            value={selectedProjectId ?? ""}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        ) : projects.length === 1 ? (
          <span className="mockups-list-project-name">{projects[0]!.name}</span>
        ) : null}
      </div>

      {error ? (
        <p className="mockups-list-error" role="alert">
          {error}
        </p>
      ) : null}

      {loading && entries.length === 0 ? (
        <p className="mockups-empty" role="status">
          Loading mock-ups…
        </p>
      ) : filtered.length === 0 ? (
        <p className="mockups-empty">
          {entries.length === 0
            ? "No mock-ups in this project yet. Open a mock-up from a chat, a ticket or Files."
            : `No ${stateLabel(filter as MockupReviewState).toLowerCase()} mock-ups in this project.`}
        </p>
      ) : phone ? filtered.map((entry) => (
        <PhoneRow key={entry.id} title={entry.name} aria-current={entry.path === currentPath || undefined} onPress={() => onOpenMockup(entry)}
          line={[stateLabel(entry.state), entry.versionLabel, entry.versionCount > 1 && `${entry.versionCount} versions`, entry.ticket?.ref].filter(Boolean).join(", ")} />
      )) : (
        <div className="mockups-list-grid">
          {filtered.map((entry) => (
            <button
              key={entry.id}
              className="mockups-list-card"
              data-current={entry.path === currentPath ? "true" : undefined}
              onClick={() => onOpenMockup(entry)}
              type="button"
            >
              <div className="mockups-list-card-head">
                <span className="mockups-list-card-name">{entry.name}</span>
                <span className="mockups-state-badge" data-state={entry.state}>
                  {stateLabel(entry.state)}
                </span>
              </div>
              <div className="mockups-list-card-meta">
                <span className="mockups-list-card-version">{entry.versionLabel}</span>
                {entry.versionCount > 1 ? <span>{`· ${entry.versionCount} versions`}</span> : null}
                {entry.ticket?.ref ? <span className="mockups-list-card-ticket">{entry.ticket.ref}</span> : null}
              </div>
              <span className="mockups-list-card-path" title={entry.relativePath}>
                {entry.relativePath}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
