// A document's header as Lens shows it: the written status with the progress
// its task boxes give (which cannot go stale), the other header keys as
// chips with a mark each (the key on hover), documents it depends on as
// links, keys Lens has no mark for as written, and an outline of its
// headings.
import type { ReactNode } from "react";
import {
  ArrowUpRight, Ticket,
  CalendarDays,
  CircleDot,
  Flag,
  FolderGit2,
  GitBranchPlus,
  Link as LinkIcon,
  ListTree,
  Tag,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { Disclosure } from "@/ui/design/primitives";
import "./project-wiki.css";
import "./nerve-home.css";
import "./page.css";
import "./components.css";
import type { ProjectDoc, ProjectDocSummary } from "@/ui/extensions/host";
import {
  checklistProgress,
  extraHeaderEntries,
  type ChecklistProgress,
  type OutlineEntry,
} from "./projectDocumentModel";
import { normalizeWikiTarget, type ProjectWikiKind } from "./projectWikiModel";

type Lookup = Map<string, { kind: ProjectWikiKind; doc: ProjectDocSummary }>;

/** Ticked of total task boxes: a small bar and a count; the words on hover. */
export function ProgressTracker({ progress }: { progress: ChecklistProgress | null }) {
  if (!progress) return null;
  const { done, total } = progress;
  const label = `${done} of ${total} tasks ticked`;
  return (
    <span
      className="lens-project-doc-progress"
      role="img"
      aria-label={label}
      title={label}
      data-complete={done === total ? "true" : undefined}
    >
      <span className="lens-project-doc-progress-bar" aria-hidden="true">
        <span style={{ width: `${Math.round((done / total) * 100)}%` }} />
      </span>
      <span className="lens-project-doc-progress-count" aria-hidden="true">
        {done}/{total}
      </span>
    </span>
  );
}

function Chip({
  icon: Icon,
  label,
  children,
  tone,
}: {
  icon: LucideIcon;
  /** Hover text and accessible name: which header key this is. */
  label: string;
  children: ReactNode;
  tone?: string;
}) {
  return (
    <span className="lens-project-wiki-chip lens-project-doc-chip" title={label} data-tone={tone}>
      <Icon aria-hidden="true" className="lens-project-doc-chip-icon" />
      <span className="lens-project-doc-sr-only">{label.split(":")[0]}: </span>
      {children}
    </span>
  );
}

export function ProjectDocumentHeader({
  doc,
  lookup,
  onOpenDocument,
  renderReference,
  linksOnly = false,
}: {
  doc: ProjectDoc;
  lookup: Lookup;
  /** Open a document this one depends on (a tab of its own). */
  onOpenDocument: (target: string) => void;
  /** How a `related` entry is shown (references become links). */
  renderReference?: (value: string) => ReactNode;
  /**
   * The Nerve Center page shell: its byline says what the header chips said
   * (status, importance, owner, date, other keys), so only the links row is drawn.
   */
  linksOnly?: boolean;
}) {
  const progress = checklistProgress(doc);
  const extras = extraHeaderEntries(doc.header);
  const dependsOn = doc.depends_on ?? [];
  const related = doc.related ?? [];
  return (
    <>
      {linksOnly ? null : (
      <div className="lens-project-wiki-chips" aria-label="Header">
        <Chip icon={CircleDot} label={`status: ${doc.status}`} tone={`status-${doc.status.toLowerCase()}`}>
          {doc.status}
        </Chip>
        <ProgressTracker progress={progress} />
        {doc.importance ? (
          <Chip icon={Flag} label={`importance: ${doc.importance}`} tone={`importance-${doc.importance.toLowerCase()}`}>
            {doc.importance}
          </Chip>
        ) : null}
        {doc.category ? <Chip icon={Tag} label={`category: ${doc.category}`}>{doc.category}</Chip> : null}
        {doc.owner ? <Chip icon={UserRound} label={`owner: ${doc.owner}`}>{doc.owner}</Chip> : null}
        {doc.repo ? <Chip icon={FolderGit2} label={`repo: ${doc.repo}`}>{doc.repo}</Chip> : null}
        {doc.date ? <Chip icon={CalendarDays} label={`date: ${doc.date}`}>{doc.date}</Chip> : null}
      </div>
      )}
      {dependsOn.length || related.length ? (
        <div className="lens-project-wiki-chips" aria-label="Links">
          {dependsOn.map((name) => {
            const target = normalizeWikiTarget(name);
            const match = lookup.get(target);
            return match ? (
              <button
                key={`depends:${name}`}
                type="button"
                className="lens-project-wiki-chip lens-project-doc-chip lens-project-doc-chip-link"
                title={`depends on: ${match.doc.title}`}
                onClick={() => onOpenDocument(target)}
              >
                <GitBranchPlus aria-hidden="true" className="lens-project-doc-chip-icon" />
                <span className="lens-project-doc-sr-only">depends on: </span>
                {match.doc.title}
                {linksOnly && <ArrowUpRight aria-hidden size={12} />}
              </button>
            ) : (
              <Chip key={`depends:${name}`} icon={GitBranchPlus} label={`depends on: ${name} (not written yet)`}>
                {name}
              </Chip>
            );
          })}
          {related.map((value) => (
            <span key={`related:${value}`} className="lens-project-wiki-chip lens-project-doc-chip" title={`related: ${value}`}>
              {/^T-\d+$/.test(value) ? <Ticket aria-hidden className="lens-project-doc-chip-icon" /> : <LinkIcon aria-hidden className="lens-project-doc-chip-icon" />}
              <span className="lens-project-doc-sr-only">related: </span>
              {renderReference ? renderReference(value) : value}
              {linksOnly && renderReference && /^T-\d+$/.test(value) && <ArrowUpRight aria-hidden size={12} />}
            </span>
          ))}
        </div>
      ) : null}
      {extras.length && !linksOnly ? (
        <div className="lens-project-wiki-chips" aria-label="Other header keys">
          {extras.map(({ key, value }) => (
            <span key={key} className="lens-project-doc-extra">
              <span className="lens-project-doc-extra-key">{key}</span> {renderReference ? renderReference(value) : value}
            </span>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** The document's headings, folded by default; a heading jumps to its section. */
export function ProjectDocumentOutline({
  entries,
  onJump,
}: {
  entries: readonly OutlineEntry[];
  onJump: (entry: OutlineEntry) => void;
}) {
  if (entries.length < 2) return null;
  return (
    <Disclosure
      className="lens-project-doc-outline"
      defaultOpen={false}
      label={
        <span className="lens-project-doc-outline-label" title="Outline">
          <ListTree aria-hidden="true" className="lens-project-doc-chip-icon" />
          <span className="lens-project-doc-sr-only">Outline</span>
        </span>
      }
      meta={String(entries.length)}
    >
      <ol className="lens-project-doc-outline-list">
        {entries.map((entry) => (
          <li key={`${entry.index}:${entry.text}`} data-level={entry.level}>
            <button type="button" onClick={() => onJump(entry)}>
              {entry.text}
            </button>
          </li>
        ))}
      </ol>
    </Disclosure>
  );
}
