import "./analytics.css";
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { AnalyticsSummaryResult, AnalyticsWindow, LensAnalyticsRuntime } from "@/runtime";
import { activeTimeValue, formatDuration, formatTokens, formatUsd, shortId } from "./analyticsFormat";
import { useAnalyticsApi, useAnalyticsQuery } from "./useAnalytics";
import {
  clearPendingProjectWork,
  onProjectWorkFocus,
  peekPendingProjectWork,
  WORK_GROUPS, type ProjectWorkFocus, type WorkGroup } from "./projectWorkLink";
import type { RankRow } from "./parts";

type TicketFocus = { ticketRef: string; ticketTitle?: string };

/**
 * Project Statistics · Work (T-1776, moved from Nexus Analytics): where this
 * project's model usage went, by ticket, role, PACT episode or review round.
 * Reads Nexus's public analytics contract (`analytics.summary({projectId})`);
 * Nexus itself never groups by ticket. A ticket link focuses one ticket.
 */
export function ProjectWorkUsage({
  projectId,
  days,
  timezone,
  api: apiOverride,
  initialFocus,
}: {
  projectId: string;
  days: 7 | 14;
  timezone: string;
  api?: LensAnalyticsRuntime | null;
  /** Fixtures and tests: the focus a ticket link would carry. */
  initialFocus?: Omit<ProjectWorkFocus, "projectId">;
}) {
  const api = useAnalyticsApi(apiOverride);
  const [pendingFocus] = useState(() => (initialFocus ? null : peekPendingProjectWork(projectId)));
  const first = initialFocus ?? pendingFocus;
  // Mounted: the waiting focus is this view's now.
  useEffect(() => clearPendingProjectWork(pendingFocus), [pendingFocus]);
  const [group, setGroup] = useState<WorkGroup>(first?.group ?? "Ticket");
  const [ticket, setTicket] = useState<TicketFocus | null>(() =>
    first?.ticketRef ? { ticketRef: first.ticketRef, ticketTitle: first.ticketTitle } : null,
  );
  // A ticket link brings the view into sight once its usage is in (the cards above load too).
  const article = useRef<HTMLElement>(null);
  const [reveal, setReveal] = useState(() => Boolean(first?.ticketRef));
  useEffect(
    () =>
      onProjectWorkFocus(projectId, (focus) => {
        if (focus.group) setGroup(focus.group);
        setTicket(focus.ticketRef ? { ticketRef: focus.ticketRef, ticketTitle: focus.ticketTitle } : null);
        setReveal(true);
      }),
    [projectId],
  );
  const range: AnalyticsWindow = days === 14 ? "14d" : "7d";
  const args = { window: range, timezone, projectId, ticketRef: ticket?.ticketRef ?? null };
  const summary = useAnalyticsQuery(api, "summary:" + JSON.stringify(args), (a) => a.summary(args));
  const data = summary.data;
  useEffect(() => {
    if (!reveal || !data) return undefined;
    const timer = window.setTimeout(() => {
      article.current?.scrollIntoView?.({ block: "start", behavior: "smooth" });
      setReveal(false);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [reveal, data]);
  const rows = data ? workRows(data, group) : [];
  const peak = Math.max(1, ...rows.map((r) => r.tokens));
  const boardMissing = data && !data.sources.boardDbAvailable && (group === "Ticket" || group === "Review rounds");
  const hasUsageSource = Boolean(data?.sources.nexusLogsDbAvailable || data?.sources.harnessUsageAvailable);
  return (
    <article className="work" aria-label="Work usage" data-testid="project-work-usage" ref={article}>
      <div className="row lens-an-work-head">
        <h2>Work</h2>
        <div className="range" role="group" aria-label="Group by">
          {WORK_GROUPS.map((g) => (
            <button key={g} type="button" aria-pressed={group === g} onClick={() => setGroup(g)}>
              {g}
            </button>
          ))}
        </div>
      </div>
      <p>Model usage on this project{ticket ? " for one ticket" : ""}, from Nexus Proxy.</p>
      {ticket ? (
        <div className="lens-an-chips lens-an-work-chips">
          <button
            type="button"
            className="lens-an-chip"
            aria-label={`Clear ticket ${ticket.ticketTitle || "This ticket"}`}
            onClick={() => setTicket(null)}
          >
            {ticket.ticketTitle || "This ticket"}
            <X aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {!api ? (
        <p>Usage needs the desktop app's analytics engine.</p>
      ) : !data ? (
        summary.status === "error" ? (
          <p role="alert">
            Couldn't read usage. <button className="link" onClick={summary.reload}>Retry</button>
          </p>
        ) : (
          <p role="status">Reading Nexus Proxy usage…</p>
        )
      ) : !hasUsageSource ? (
        <p role="status">Proxy log unavailable. Lens can't read the Nexus Proxy request log on this machine.</p>
      ) : (
        <>
          {boardMissing ? <p role="status">Action Board unavailable: tickets and review rounds can't be matched.</p> : null}
          {rows.length ? (
            <div className="lens-an-work-rows" role="list" aria-label={`Usage by ${group.toLowerCase()}`}>
              <div className="lens-an-work-cols" aria-hidden="true">
                <small>{group === "Review rounds" ? "Reviews" : group}</small>
                <span />
                <small>Tokens</small>
                <small>Active</small>
                <small>Est. cost</small>
              </div>
              {rows.map((r) => (
                <div
                  key={r.id}
                  role="listitem"
                  className="entry lens-an-work-row"
                  data-unattributed={r.unattributed ? "true" : undefined}
                  title={r.title}
                >
                  <span className="name">
                    <span className="lens-an-work-name">{r.name}</span>
                    {r.sub ? <small>{r.sub}</small> : null}
                  </span>
                  <span className="track">
                    <i style={{ width: `${(100 * r.tokens) / peak}%` }} />
                  </span>
                  <b className="lens-an-num">{formatTokens(r.tokens)}</b>
                  <small className="lens-an-num">{r.second}</small>
                  <small className="lens-an-num">{formatUsd(r.cost)}</small>
                </div>
              ))}
            </div>
          ) : (
            <p role="status">No {group === "Review rounds" ? "review" : group.toLowerCase()} usage in this period.</p>
          )}
          {group === "Ticket" ? (
            <div className="lens-an-legend lens-an-work-legend">
              <span className="lens-an-key" data-verdict="passed">Passed review</span>
              <span className="lens-an-key" data-verdict="held">Held</span>
              <span>Attribution: PACT episode, then Board ticket interval, else Unattributed</span>
            </div>
          ) : null}
        </>
      )}
    </article>
  );
}

export function workRows(summary: AnalyticsSummaryResult, group: WorkGroup): RankRow[] {
  if (group === "Ticket") {
    const rows: RankRow[] = summary.byTicket.map((t) => ({
      id: t.ticketRef,
      // Ticket numbers stay out of the UI: the title names the work.
      name: t.title || "Untitled ticket",
      sub: (
        <>
          {[t.agents.map((a) => a.agentName).join(", "), t.status ? t.status.replace(/_/g, " ") : ""]
            .filter(Boolean)
            .join(" · ")}
          {t.heldRounds + t.passedRounds > 0 ? (
            <span className="lens-an-rounds" aria-label={`${t.heldRounds} held, ${t.passedRounds} passed`}>
              {Array.from({ length: t.heldRounds }, (_, i) => (
                <i key={"h" + i} data-verdict="held" />
              ))}
              {Array.from({ length: t.passedRounds }, (_, i) => (
                <i key={"p" + i} data-verdict="passed" />
              ))}
            </span>
          ) : null}
        </>
      ),
      tokens: t.totals.totalTokens,
      second: activeTimeValue(t.totals),
      cost: t.totals.costUsd,
    }));
    // Usage with no ticket at the time of the request (tokens and cost add up; active time does not).
    const ticketTokens = summary.byTicket.reduce((s, t) => s + t.totals.totalTokens, 0);
    const restTokens = summary.totals.totalTokens - ticketTokens;
    if (restTokens > 0) {
      const ticketCost = summary.byTicket.reduce((s, t) => s + (t.totals.costUsd ?? 0), 0);
      rows.push({
        id: "unattributed",
        name: "Unattributed",
        sub: "no ticket at the time of the request",
        tokens: restTokens,
        second: "—",
        cost: summary.totals.costUsd == null ? null : Math.max(0, summary.totals.costUsd - ticketCost),
        unattributed: true,
        title: "Active time isn't split for unattributed usage",
      });
    }
    return rows;
  }
  if (group === "Role") {
    return summary.byRole.map((r) => ({
      id: r.role,
      name: r.role,
      sub: `${r.agentCount} ${r.agentCount === 1 ? "agent" : "agents"}`,
      tokens: r.totals.totalTokens,
      second: activeTimeValue(r.totals),
      cost: r.totals.costUsd,
      unattributed: r.role === "Unassigned",
    }));
  }
  if (group === "Episode") {
    return summary.byEpisode.map((e) => ({
      id: e.episodeId,
      name: `Episode · ${shortId(e.episodeId)}`,
      sub: `${e.agentName} · ${e.turnCount} ${e.turnCount === 1 ? "turn" : "turns"}`,
      tokens: e.totals.totalTokens,
      second: activeTimeValue(e.totals),
      cost: e.totals.costUsd,
    }));
  }
  const r = summary.reviewRounds;
  if (!r.totalReviewRounds && !r.reviewRequests) return [];
  return [
    {
      id: "reviews",
      name: "All reviews",
      sub: `${r.totalReviewRounds} ${r.totalReviewRounds === 1 ? "round" : "rounds"} · ${r.passedRounds} passed · ${r.heldRounds} held`,
      tokens: r.reviewTokens,
      second: formatDuration(r.reviewActiveTimeMs),
      cost: r.reviewCostUsd,
    },
  ];
}
