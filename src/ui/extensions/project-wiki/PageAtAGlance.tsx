// Obsidian Deco cover details and "At a glance" views for the six Nerve Center
// document types. Every markdown/component block renders through the caller's
// ProjectPageBody slice so file comments and interactive blocks keep working.
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { PageBlockAnchor } from "./pageSlots";
import type { Chapter } from "./pageFormat/chapters";
import type {
  DocumentTypeLayout,
  NodeSlice,
  PlanWayStep,
  RcaChainStep,
} from "./pageDocumentTypes";
import "./pageAtAGlance.css";

export function DecoCoverExtras({
  layout,
  onJumpToStep,
  frame,
}: {
  layout: DocumentTypeLayout;
  onJumpToStep: (step: RcaChainStep) => void;
  /** Puts the comments of a part around it. */
  frame?: (block: PageBlockAnchor, children: ReactNode) => ReactNode;
}) {
  const framed = (drawn: ReactNode) =>
    layout.bottomLineBlock && frame ? <div className="nd-cover-said">{frame(layout.bottomLineBlock, drawn)}</div> : drawn;
  const bottomLine = layout.bottomLine ? framed(<p className="nd-cover-bl">{layout.bottomLine}</p>) : null;
  if (layout.type === "plans") {
    return (
      <>
        {bottomLine}
        {layout.planWay ? <PlanWayTrack steps={layout.planWay} /> : null}
      </>
    );
  }
  if (layout.type === "reports") {
    return layout.reportOutcome ? framed(<p className="nd-cover-outcome">{layout.reportOutcome}</p>) : null;
  }
  if (layout.type === "rcas") {
    return (
      <>
        {bottomLine}
        {layout.rcaChain ? (
          <ol className="nd-chain" aria-label="Investigation chain">
            {layout.rcaChain.map((step) => {
              const available = Boolean(step.chapterId || step.headingLine);
              return (
                <li key={step.label} className={available ? undefined : "is-missing"}>
                  <button
                    type="button"
                    disabled={!available}
                    onClick={() => onJumpToStep(step)}
                  >
                    {step.label}
                  </button>
                </li>
              );
            })}
          </ol>
        ) : null}
      </>
    );
  }
  if (layout.type === "specs" || layout.type === "documents") {
    return null;
  }
  return bottomLine;
}

function PlanWayTrack({ steps }: { steps: readonly PlanWayStep[] }) {
  return (
    <ol className="nd-way" aria-label="Plan progress">
      {steps.map((step) => (
        <li
          key={step.label}
          className={step.state === "ok" ? "is-ok" : step.state === "now" ? "is-now" : undefined}
          aria-current={step.state === "now" ? "step" : undefined}
        >
          {step.label}
        </li>
      ))}
    </ol>
  );
}

function ProgressRing({ done, total }: { done: number; total: number }) {
  const segments = Math.max(1, total);
  const full = 2 * Math.PI;
  const step = full / segments;
  const gap = segments > 1 ? Math.min(0.06, step * 0.22) : 0;
  const point = (angle: number) =>
    `${(50 + Math.cos(angle) * 43).toFixed(1)} ${(50 + Math.sin(angle) * 43).toFixed(1)}`;

  return (
    <div className="ng-ring" role="img" aria-label={`${done} of ${total} steps done`}>
      <svg viewBox="0 0 100 100" aria-hidden="true">
        {segments === 1 ? (
          <circle
            cx="50"
            cy="50"
            r="43"
            className={done > 0 ? "is-on" : undefined}
          />
        ) : (
          Array.from({ length: segments }, (_, index) => {
            const start = index * step - Math.PI / 2 + gap;
            const end = (index + 1) * step - Math.PI / 2 - gap;
            const largeArc = end - start > Math.PI ? 1 : 0;
            return (
              <path
                key={index}
                className={index < done ? "is-on" : undefined}
                d={`M${point(start)}A43 43 0 ${largeArc} 1 ${point(end)}`}
              />
            );
          })
        )}
      </svg>
      <span aria-hidden="true">
        <b>{done}</b>
        of {total}
      </span>
    </div>
  );
}

export function PageAtAGlance({
  layout,
  paged,
  renderSlice,
  renderInlineMarkdown,
  onSelectChapter,
}: {
  layout: DocumentTypeLayout;
  paged: boolean;
  renderSlice: (slice: NodeSlice, keyPrefix: string) => ReactNode;
  renderInlineMarkdown: (markdown: string, key: string) => ReactNode;
  onSelectChapter: (chapter: Chapter) => void;
}) {
  const renderRemaining = () =>
    paged
      ? null
      : layout.remainingSlices.map((slice, idx) => (
          <div key={`rest:${slice.offset}:${idx}`} className="ng-rest">
            {renderSlice(slice, `rest:${idx}`)}
          </div>
        ));

  if (layout.type === "plans" && layout.plan) {
    const { goals, nonGoals, tasks, progress } = layout.plan;
    const total = progress?.total ?? 0;
    const done = progress?.done ?? 0;
    return (
      <div className="ng-glance" data-doc-type="plans">
        {goals || nonGoals ? (
          <div className={`ng-duo${goals && nonGoals ? "" : " is-single"}`}>
            {goals ? (
              <section className="ng-duo-col" data-start-line={goals.headingLine}>
                <h2>What it brings</h2>
                {renderSlice(goals.body, "goals")}
              </section>
            ) : null}
            {nonGoals ? (
              <section className="ng-duo-col is-muted" data-start-line={nonGoals.headingLine}>
                <h2>Not part of it</h2>
                {renderSlice(nonGoals.body, "non-goals")}
              </section>
            ) : null}
          </div>
        ) : null}
        {tasks ? (
          <section className={`ng-steps ng-card${total > 0 ? "" : " is-plain"}`} data-start-line={tasks.headingLine}>
            {total > 0 ? <ProgressRing done={done} total={total} /> : null}
            <div className="ng-steps-body">
              <h2>Steps</h2>
              <div className="ng-big-list">{renderSlice(tasks.body, "tasks")}</div>
            </div>
          </section>
        ) : null}
        {layout.preamble.nodes.length ? (
          <div className="ng-preamble">{renderSlice(layout.preamble, "preamble")}</div>
        ) : null}
        {renderRemaining()}
      </div>
    );
  }

  if (layout.type === "reports" && layout.report) {
    const { metrics, summary, shortItems, findings, fixOrder, evidence } = layout.report;
    return (
      <div className="ng-glance" data-doc-type="reports">
        {metrics.length ? (
          <div className="ng-nums" aria-label="Report summary numbers">
            {metrics.map((item) => (
              <span key={item.label}>
                <b>{item.count}</b>
                {item.label}
              </span>
            ))}
          </div>
        ) : null}
        {layout.preamble.nodes.length ? (
          <div className="ng-preamble">{renderSlice(layout.preamble, "preamble")}</div>
        ) : null}
        {summary ? (
          <section className="ng-section" data-start-line={summary.headingLine}>
            <h2>In short</h2>
            {shortItems ? (
              <div className="ng-short">
                {shortItems.map((item, index) => (
                  <div key={index} className="ng-short-row">
                    <em className={item.severity ? `is-${item.severity}` : undefined}>
                      {item.severityLabel}
                    </em>
                    <div className="ng-short-body">
                      {renderInlineMarkdown(item.markdown, `short:${index}`)}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              renderSlice(summary.body, "summary")
            )}
          </section>
        ) : null}
        {!paged && findings ? (
          <section className="ng-section ng-findings" data-start-line={findings.section.headingLine}>
            <h2>{findings.section.title}</h2>
            {findings.intro.nodes.length ? renderSlice(findings.intro, "findings-intro") : null}
            {findings.items.length ? (
              findings.items.map((item, index) => (
                <details key={`${index}:${item.title}`} className="ng-accordion" open={index === 0}>
                  <summary>
                    <i>{index + 1}</i>
                    <b>{item.cleanTitle}</b>
                    <span className="ng-acc-tag" />
                    <ChevronDown size={14} aria-hidden="true" className="ng-acc-chevron" />
                  </summary>
                  <div className="ng-accordion-body">
                    {renderSlice(item.body, `finding:${index}`)}
                  </div>
                </details>
              ))
            ) : null}
          </section>
        ) : null}
        {!paged && fixOrder ? (
          <section className="ng-card ng-order" data-start-line={fixOrder.headingLine}>
            <h2>What to repair first</h2>
            <div className="ng-big-list">{renderSlice(fixOrder.body, "fix-order")}</div>
          </section>
        ) : null}
        {renderRemaining()}
        {!paged && evidence ? (
          <section className="ng-section" data-start-line={evidence.headingLine}>
            <h2>{evidence.title}</h2>
            {renderSlice(evidence.body, "evidence")}
          </section>
        ) : null}
      </div>
    );
  }

  if (layout.type === "rcas" && layout.rca) {
    const { impact, causes, fix, verification } = layout.rca;
    return (
      <div className="ng-glance" data-doc-type="rcas">
        {layout.preamble.nodes.length ? (
          <div className="ng-preamble">{renderSlice(layout.preamble, "preamble")}</div>
        ) : null}
        {impact ? (
          <section className="ng-section" data-start-line={impact.headingLine}>
            <h2>What happened</h2>
            {renderSlice(impact.body, "impact")}
          </section>
        ) : null}
        {!paged && causes ? (
          <section className="ng-section ng-causes" data-start-line={causes.section.headingLine}>
            <h2>
              Why
              {causes.items.length ? <small>{causes.items.length} causes</small> : null}
            </h2>
            {causes.intro.nodes.length ? renderSlice(causes.intro, "causes-intro") : null}
            {causes.items.map((item, index) => (
              <details
                key={`${index}:${item.title}`}
                className="ng-accordion"
                open={item.status === "open" || causes.items.length < 3}
              >
                <summary>
                  <i>{String.fromCharCode(65 + (index % 26))}</i>
                  <b>{item.cleanTitle}</b>
                  {item.status ? (
                    <em className={`ng-cause-state is-${item.status}`}>
                      {item.status === "open" ? "Still open" : "Repaired"}
                    </em>
                  ) : (
                    <span className="ng-acc-tag" />
                  )}
                  <ChevronDown size={14} aria-hidden="true" className="ng-acc-chevron" />
                </summary>
                <div className="ng-accordion-body">
                  {renderSlice(item.body, `cause:${index}`)}
                </div>
              </details>
            ))}
          </section>
        ) : null}
        {!paged && fix ? (
          <section className="ng-card ng-order" data-start-line={fix.headingLine}>
            <h2>The repair</h2>
            {renderSlice(fix.body, "fix")}
          </section>
        ) : null}
        {!paged && verification ? (
          <section className="ng-section" data-start-line={verification.headingLine}>
            <h2>How we know it is gone</h2>
            {renderSlice(verification.body, "verification")}
          </section>
        ) : null}
        {renderRemaining()}
      </div>
    );
  }

  if (layout.type === "briefs" && layout.brief) {
    const { whatChanged, todo } = layout.brief;
    return (
      <div className="ng-glance ng-letter" data-doc-type="briefs">
        {layout.preamble.nodes.length ? (
          <div className="ng-preamble">{renderSlice(layout.preamble, "preamble")}</div>
        ) : null}
        {whatChanged ? (
          <section className="ng-section" data-start-line={whatChanged.headingLine}>
            <h2>What changed</h2>
            {renderSlice(whatChanged.body, "what-changed")}
          </section>
        ) : null}
        {todo ? (
          <section className="ng-todo" data-start-line={todo.headingLine}>
            <h2>What you need to do</h2>
            <div className="ng-big-list">{renderSlice(todo.body, "todo")}</div>
          </section>
        ) : null}
        {renderRemaining()}
      </div>
    );
  }

  if (layout.type === "specs") {
    return (
      <div className="ng-glance ng-spec-num" data-doc-type="specs">
        {layout.preamble.nodes.length ? (
          <div className="ng-preamble">{renderSlice(layout.preamble, "preamble")}</div>
        ) : null}
        {renderRemaining()}
      </div>
    );
  }

  // Documents (and fallback)
  return (
    <div className="ng-glance" data-doc-type="documents">
      {layout.documentChapters.length > 2 ? (
        <nav className="ng-ch-grid" aria-label="Chapters">
          {layout.documentChapters.map((chapter, index) => (
            <button
              key={chapter.id}
              type="button"
              onClick={() => onSelectChapter(chapter)}
            >
              <i>{chapter.number || index + 1}</i>
              <span>{chapter.label}</span>
            </button>
          ))}
        </nav>
      ) : null}
      {layout.preamble.nodes.length ? (
        <div className="ng-preamble">{renderSlice(layout.preamble, "preamble")}</div>
      ) : null}
      {renderRemaining()}
    </div>
  );
}
