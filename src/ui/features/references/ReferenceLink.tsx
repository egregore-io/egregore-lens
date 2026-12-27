// A reference as something to click, on every surface: Markdown links that
// carry a reference (agent chats, channels, documents) and plain text that
// names one (comment entries, board card text). Opening goes through the
// reference's kind (one registry); it never replaces the view. A reference
// whose kind cannot open it here stays plain text.
import "./references.css";
import {
  Fragment,
  memo,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useMemo,
  useSyncExternalStore,
} from "react";
import { addressPathOf, isAbsolutePath, joinPath, trimFolder } from "@/files/paths";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { openReferenceOverlay } from "./chips/referenceOverlay";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { MarkdownPathLink, parseWebLink } from "@/ui/features/chat/rendering/MarkdownPathLink";
import { isLinkableLocalPath, mayHoldLocalPath, parseLocalFileLink, splitTrailingPathPunctuation } from "@/ui/features/chat/rendering/localFileLink";
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import {
  openProjectPageInNerveCenter,
  parseProjectPageLink,
} from "@/ui/features/projects/projectPageLink";
import { projectPageRefHref, type ProjectPageLinkTarget } from "@/ui/features/projects/projectPageUri";
import { commitRefHref, parseCommitLink } from "@/ui/features/projects/commitUri";
import { parseSymbolLink, symbolRefHref } from "@/ui/features/projects/symbolUri";
import { openFileInApp } from "./chips/referenceSource";
import { DiscussionChip } from "./chips/DiscussionChip";
import { DecisionChip, ScopedChip, TicketChip } from "./chips/kindChips";
import { QuestionReference } from "./chips/QuestionReference";
import { KnownNamesContext, useReferenceScope } from "./ReferenceScope";
import { markdownCodeRanges } from "./markdownCodeRanges";
export { ProjectReferenceScope, ReferenceScope, useReferenceScope } from "./ReferenceScope";
import {
  REFERENCE_LINK_LIMIT,
  bareCodeAgent,
  codeSpanReferences,
  describeReference,
  hrefForReference,
  isHomePath,
  isScopedReferenceKind,
  openReference,
  referenceKind,
  referenceKindsRevision,
  registerReferenceKind,
  resolveScopedReference,
  scanReferences,
  scopedReferencesRevision,
  subscribeReferenceKinds,
  subscribeScopedReferences,
  type CodeSpanLink,
  type Reference,
} from "./references";

type Navigator = { to(ref: ReturnType<typeof projectsDashboardViewRef>): void };

// Non-chip references use the same overlay as chat; embedded hosts may lack one.
const ticket = referenceKind("ticket");
if (ticket) {
  registerReferenceKind({
    ...ticket,
    open(ref, context) {
      if (openReferenceOverlay({ kind: "ticket", alias: ref.value })) return true;
      const layout = context.layout as LayoutPort | undefined;
      if (!layout) return false;
      openTaskTab(layout, ref.value);
      return true;
    },
  });
}

let landing = 0;

/**
 * A decision opens in its project's Decisions tab: the alias is looked up on
 * click (the store's answer, never the text), and only a decision record with
 * the same alias and a project opens; anything else opens nothing.
 */
async function openDecision(
  alias: string,
  navigation: Navigator,
  runtime: LensRuntimeContract | undefined,
): Promise<boolean> {
  if (!runtime) return false;
  try {
    const found = await runtime.projects.lookupRef(alias);
    const decision = found?.kind === "decision" ? found.decision : null;
    if (!decision || decision.ref !== alias || !decision.project_id) return false;
    const view = projectsDashboardViewRef(decision.project_id);
    if (view.kind !== "extension-surface") return false;
    landing += 1;
    navigation.to({
      ...view,
      params: { ...view.params, tab: "decisions", decision: decision.id, decisionRef: decision.ref, landing },
    });
    return true;
  } catch {
    return false;
  }
}

const decision = referenceKind("decision");
if (decision) {
  registerReferenceKind({
    ...decision,
    open(ref, context) {
      const navigation = context.navigation as Navigator | undefined;
      const runtime = context.runtime as LensRuntimeContract | undefined;
      if (!navigation) return false;
      void openDecision(ref.value, navigation, runtime);
      return true;
    },
  });
}

const projectPage = referenceKind("project-page");
if (projectPage) {
  registerReferenceKind({
    ...projectPage,
    open(ref, context) {
      const navigation = context.navigation as Navigator | undefined;
      const parsed = parseProjectPageLink(ref.value);
      if (!navigation || !parsed) return false;
      return openProjectPageInNerveCenter(parsed, navigation);
    },
  });
}

const commitRef = referenceKind("commit");
if (commitRef) {
  registerReferenceKind({
    ...commitRef,
    open(ref) {
      const parsed = parseCommitLink(ref.value);
      if (!parsed) return false;
      return openReferenceOverlay({ kind: "commit", target: parsed, projectId: parsed.projectId ?? null });
    },
  });
}

const symbolRef = referenceKind("symbol");
if (symbolRef) {
  registerReferenceKind({
    ...symbolRef,
    open(ref, context) {
      const parsed = parseSymbolLink(ref.value);
      const runtime = context.runtime as LensRuntimeContract | undefined;
      const layout = context.layout as LayoutPort | undefined;
      if (!parsed || !parsed.projectId || !runtime?.projects?.resolveSymbols) return false;
      void runtime.projects
        .resolveSymbols(parsed.projectId, [
          {
            name: parsed.name,
            ...(parsed.repo ? { repo: parsed.repo } : {}),
            ...(parsed.path ? { path: parsed.path } : {}),
          },
        ])
        .then((rows) => {
          const match = rows.find((row) => row.name === parsed.name) ?? rows[0] ?? null;
          if (match) openFileInApp(match.path, layout, match.line);
        })
        .catch(() => {});
      return true;
    },
  });
}

/** A reference to click; plain text when its kind cannot open it here. */
export function ReferenceLink({ reference, children }: { reference: Reference; children: ReactNode }) {
  if (reference.kind === "discussion") return <DiscussionChip written={reference.text}>{children}</DiscussionChip>;
  if (reference.kind === "question") return <QuestionReference token={reference.value} written={reference.text}>{children}</QuestionReference>;
  if (isScopedReferenceKind(reference.kind)) return <ScopedReferenceLink reference={reference}>{children}</ScopedReferenceLink>;
  return <KindReferenceLink reference={reference}>{children}</KindReferenceLink>;
}

function KindReferenceLink({ reference, children }: { reference: Reference; children: ReactNode }) {
  const layout = useLayoutPortOptional();
  const navigation = useNavigationOptional();
  const runtime = useLensRuntimeOptional();
  const openable = Boolean(referenceKind(reference.kind)?.open);
  if (!openable) return <>{children}</>;
  // Tickets and decisions are chips with a peek (the approved reference styles).
  const alias = reference.alias ?? reference.value;
  if (reference.kind === "ticket") return <TicketChip alias={alias} written={reference.text} />;
  if (reference.kind === "decision") return <DecisionChip alias={alias} written={reference.text} />;
  const hint = describeReference(reference) ?? `Open ${reference.text}`;
  return (
    <button
      type="button"
      className="lens-ref-link"
      data-kind={reference.kind}
      title={hint}
      onClick={(event: MouseEvent) => {
        // Inside a card or a row: the reference opens, nothing around it does.
        event.preventDefault();
        event.stopPropagation();
        openReference(reference, {
          ...(layout ? { layout } : {}),
          ...(navigation ? { navigation } : {}),
          ...(runtime ? { runtime } : {}),
        });
      }}
    >
      {children}
    </button>
  );
}

function sameScopedEntry(
  a: ReturnType<typeof resolveScopedReference>,
  b: ReturnType<typeof resolveScopedReference>,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.label === b.label && a.jobRole === b.jobRole;
}

/**
 * A plugin's kind: linked only when its owner resolves the token in THIS
 * surface's scope; a click opens what the owner confirms for the same
 * identity then (never another one, never by name alone).
 */
const ScopedReferenceLink = memo(function ScopedReferenceLink({
  reference,
  children,
}: {
  reference: Reference;
  children: ReactNode;
}) {
  const scope = useReferenceScope();
  const known = useContext(KnownNamesContext);
  // Subscribe to this single reference's resolved entry rather than
  // the raw global scopedRevision counter so unrelated reference updates
  // (e.g. a channel/message lookup or another agent spawning) do not re-render
  // unchanged chips.
  const cachedEntryRef = useRef<ReturnType<typeof resolveScopedReference>>(undefined as never);
  const readEntry = useCallback(() => {
    const next = resolveScopedReference(reference, scope);
    if (sameScopedEntry(cachedEntryRef.current, next)) return cachedEntryRef.current;
    cachedEntryRef.current = next;
    return next;
  }, [reference, scope]);
  const entry = useSyncExternalStore(subscribeScopedReferences, readEntry, readEntry);
  if (!entry) return <>{known?.(reference.text) ?? children}</>;
  // An agent, a channel or a message: its chip, its peek (the owner's own answer).
  return <ScopedChip reference={reference} entry={entry} scope={scope} />;
});

// The user's home, read once PER RUNTIME (a replaced runtime reads its own), for `~/` paths.
type Home = { value: string | null | undefined; ready: Promise<void> };
const homes = new WeakMap<object, Home>();

function homeOf(runtime: LensRuntimeContract): Home {
  let home = homes.get(runtime);
  if (home) return home;
  const entry: Home = { value: undefined, ready: Promise.resolve() };
  entry.ready = (async () => {
    try {
      const read = runtime.workspace?.getUserHomePath;
      const path = read ? await read() : null;
      const clean = typeof path === "string" ? trimFolder(path) : "";
      entry.value = isAbsolutePath(clean) && clean !== "/" ? clean : null;
    } catch {
      entry.value = null;
    }
  })();
  homes.set(runtime, entry);
  return entry;
}

function useHome(): string | null {
  const runtime = useLensRuntimeOptional();
  const home = runtime ? homeOf(runtime) : null;
  const [, setKnown] = useState(0);
  useEffect(() => {
    if (!home || home.value !== undefined) return;
    let live = true;
    void home.ready.then(() => {
      if (live) setKnown((value) => value + 1);
    });
    return () => {
      live = false;
    };
  }, [home]);
  return home?.value ?? null;
}

/** A `~/` path opens as the absolute path under this runtime's home; plain until that is known. */
function HomePathLink({
  reference,
  trailingPunct,
  children,
}: {
  reference: Reference;
  trailingPunct?: string;
  children: ReactNode;
}) {
  const home = useHome();
  if (!home) {
    return (
      <>
        <span className="lens-ref-plain">{children}</span>
        {trailingPunct}
      </>
    );
  }
  const [, rawTrailing] = splitTrailingPathPunctuation(reference.text);
  const hasRawTrailingOnPath =
    !reference.line &&
    rawTrailing.length > 0 &&
    reference.text.slice(0, reference.text.length - rawTrailing.length) === reference.value;
  const absolute = `${joinPath(home, reference.value.slice(2))}${reference.line ? `:${reference.line}` : ""}`;
  return (
    <MarkdownPathLink
      href={absolute}
      {...(hasRawTrailingOnPath ? { rawTrailing } : {})}
      {...(trailingPunct ? { "data-trailing-punct": trailingPunct } : {})}
    >
      {children}
    </MarkdownPathLink>
  );
}

/**
 * Any reference, drawn as what it opens: a path in Files, a local address in
 * the in-app browser, every other kind through its own opener.
 */
export function ReferenceAnchor({
  reference,
  trailingPunct,
  projectId,
  children,
}: {
  reference: Reference;
  trailingPunct?: string;
  projectId?: string | null;
  children: ReactNode;
}) {
  if (isHomePath(reference)) return <HomePathLink reference={reference} trailingPunct={trailingPunct}>{children}</HomePathLink>;
  if (
    reference.kind === "path" ||
    reference.kind === "address" ||
    reference.kind === "project-page" ||
    reference.kind === "commit" ||
    reference.kind === "symbol"
  ) {
    let href = hrefForReference(reference);
    if (reference.kind === "commit" && projectId) {
      const parsed = parseCommitLink(reference.value);
      if (parsed && !parsed.projectId) {
        href = commitRefHref({ ...parsed, projectId });
      }
    } else if (reference.kind === "symbol" && projectId) {
      const parsed = parseSymbolLink(reference.value);
      if (parsed && !parsed.projectId) {
        href = symbolRefHref({ ...parsed, projectId });
      }
    }
    return (
      <MarkdownPathLink
        href={href}
        {...(trailingPunct ? { "data-trailing-punct": trailingPunct } : {})}
      >
        {children}
      </MarkdownPathLink>
    );
  }
  return <ReferenceLink reference={reference}>{children}</ReferenceLink>;
}

const noSubscription = () => () => {};

const RELATIVE_PROJECT_PAGE_EXACT =
  /^(plans|docs|reports)\/([A-Za-z0-9][A-Za-z0-9._-]*)\.md(?:#([^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+))?$/i;
const MARKDOWN_PROJECT_LINK = /\[([^\]\r\n]+)\]\(([^)\s]+)\)/g;
const RELATIVE_PROJECT_PAGE_IN_TEXT =
  /(?<![\w:/.-])(?:plans|docs|reports)\/[A-Za-z0-9][A-Za-z0-9._-]*\.md(?:#[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+)?/gi;
const ABSOLUTE_PATH_IN_TEXT =
  /(?<![\w:/.-])(?:\/|[a-z]:(?:\\|\/(?!\/)))[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+/gi;
// A bare web address, as chat's Markdown autolinks it (http and https only).
const WEB_URL_IN_TEXT =
  /(?<![\w@/.:-])https?:\/\/[^\s`<>"'\u201c\u2018\u201d\u2019\u00bb]+/gi;

function relativeProjectPageTarget(raw: string, projectId: string): ProjectPageLinkTarget | null {
  const match = RELATIVE_PROJECT_PAGE_EXACT.exec(raw.trim());
  if (!match) return null;
  const [, kind, slug, anchor] = match;
  const uri = `lens://project/${projectId}/${kind!.toLowerCase()}/${slug}${anchor ? `#${anchor}` : ""}`;
  return parseProjectPageLink(uri);
}

/**
 * A Markdown link target chat opens: a linkable local file, or an http(s)
 * address (chat's own allowlist; javascript:, data: and the rest stay text).
 */
function openableMarkdownTarget(dest: string, label: string): boolean {
  const parsed = parseLocalFileLink({ href: dest, text: label });
  if (parsed) return isLinkableLocalPath(parsed.path);
  return parseWebLink(dest) !== null;
}

type ExtraLinkSpan = {
  start: number;
  end: number;
  href: string;
  label: string;
};

function scanExtraProjectLinks(segment: string, projectId: string | null, limit: number): ExtraLinkSpan[] {
  if (limit <= 0 || !segment) return [];
  const raw: ExtraLinkSpan[] = [];
  if (segment.includes("](")) {
    for (const match of segment.matchAll(MARKDOWN_PROJECT_LINK)) {
      const label = match[1]?.trim();
      const dest = match[2]?.trim();
      if (!label || !dest) continue;
      const target = parseProjectPageLink(dest) ?? (projectId ? relativeProjectPageTarget(dest, projectId) : null);
      if (target) {
        const start = match.index ?? 0;
        raw.push({ start, end: start + match[0].length, href: projectPageRefHref(target), label });
        continue;
      }
      const commitTarget = parseCommitLink(dest);
      if (commitTarget) {
        const start = match.index ?? 0;
        const resolved = !commitTarget.projectId && projectId ? { ...commitTarget, projectId } : commitTarget;
        raw.push({ start, end: start + match[0].length, href: commitRefHref(resolved), label });
        continue;
      }
      const symbolTarget = parseSymbolLink(dest);
      if (symbolTarget) {
        const start = match.index ?? 0;
        const resolved = !symbolTarget.projectId && projectId ? { ...symbolTarget, projectId } : symbolTarget;
        raw.push({ start, end: start + match[0].length, href: symbolRefHref(resolved), label });
      }
    }
  }
  if (projectId && /(?:plans|docs|reports)\//i.test(segment)) {
    for (const match of segment.matchAll(RELATIVE_PROJECT_PAGE_IN_TEXT)) {
      const [written] = splitTrailingPathPunctuation(match[0]);
      const target = relativeProjectPageTarget(written, projectId);
      if (!target) continue;
      const start = match.index ?? 0;
      raw.push({ start, end: start + written.length, href: projectPageRefHref(target), label: written });
    }
  }
  // An absolute path names a file on this machine with or without a project.
  if (mayHoldLocalPath(segment)) {
    for (const match of segment.matchAll(ABSOLUTE_PATH_IN_TEXT)) {
      const [written] = splitTrailingPathPunctuation(match[0]);
      const parsed = parseLocalFileLink({ href: written, text: written });
      if (!parsed || !isLinkableLocalPath(parsed.path)) continue;
      const start = match.index ?? 0;
      raw.push({ start, end: start + written.length, href: addressPathOf(written), label: written });
    }
  }
  // A bare http(s) address is chat's web link.
  if (/https?:\/\//i.test(segment)) {
    for (const match of segment.matchAll(WEB_URL_IN_TEXT)) {
      const [written] = splitTrailingPathPunctuation(match[0]);
      if (!parseWebLink(written)) continue;
      const start = match.index ?? 0;
      raw.push({ start, end: start + written.length, href: written, label: written });
    }
  }
  if (!raw.length) return [];
  raw.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: ExtraLinkSpan[] = [];
  let cursor = 0;
  for (const span of raw) {
    if (kept.length >= limit) break;
    if (span.start < cursor) continue;
    kept.push(span);
    cursor = span.end;
  }
  return kept;
}

/**
 * Plain text (a comment entry, board text) with its references clickable:
 * references in the prose, and the references inside a backticked span
 * (shown as code; a span that is exactly one reference or http(s) URL links
 * whole). At most REFERENCE_LINK_LIMIT links per text; everything else stays
 * as written. `code`: a backticked span with no reference in it is shown as
 * code too, without its backticks (a comment, as the description shows it);
 * it is still plain text, never HTML. `projectId`: when set, also linkifies
 * relative Nerve Center page paths (`plans/<slug>.md`, `docs/...`, `reports/...`),
 * Markdown `lens://project/...` links. Absolute local paths, bare http(s)
 * addresses and Markdown links to either (`[label](target)`, the label shown)
 * link with or without it, as chat draws them.
 */
export function ReferenceText({
  text,
  code = false,
  projectId = null,
}: {
  text: string;
  code?: boolean;
  projectId?: string | null;
}) {
  // A kind bound or unbound (a plugin activating) draws the text afresh.
  useSyncExternalStore(subscribeReferenceKinds, referenceKindsRevision, referenceKindsRevision);
  const scope = useReferenceScope();
  const ranges = useMemo(() => markdownCodeRanges(text), [text]);
  const hasBareName = scope && ranges.some(range => range.code && bareCodeAgent(range.code));
  useSyncExternalStore(hasBareName ? subscribeScopedReferences : noSubscription, scopedReferencesRevision, scopedReferencesRevision);
  const parts: ReactNode[] = [];
  let left = REFERENCE_LINK_LIMIT;
  const emitPlainProse = (from: number, to: number) => {
    const segment = text.slice(from, to);
    let at = 0;
    for (const span of scanReferences(segment, left)) {
      if (span.start > at) parts.push(<Fragment key={`t${from + at}`}>{segment.slice(at, span.start)}</Fragment>);
      parts.push(<ReferenceAnchor key={`r${from + span.start}`} reference={span.ref} projectId={projectId}>{span.ref.text}</ReferenceAnchor>);
      left -= 1;
      at = span.end;
    }
    if (at < segment.length) parts.push(<Fragment key={`t${from + at}`}>{segment.slice(at)}</Fragment>);
  };
  const prose = (from: number, to: number) => {
    const segment = text.slice(from, to);
    const extras = projectId || segment.includes("](") || mayHoldLocalPath(segment) ? scanExtraProjectLinks(segment, projectId, left) : [];
    if (!extras.length) {
      emitPlainProse(from, to);
      return;
    }
    let at = 0;
    for (const extra of extras) {
      if (extra.start > at) emitPlainProse(from + at, from + extra.start);
      if (left > 0) {
        parts.push(<MarkdownPathLink key={`p${from + extra.start}`} href={extra.href}>{extra.label}</MarkdownPathLink>);
        left -= 1;
      } else {
        parts.push(<Fragment key={`t${from + extra.start}`}>{segment.slice(extra.start, extra.end)}</Fragment>);
      }
      at = extra.end;
    }
    if (at < segment.length) emitPlainProse(from + at, to);
  };
  let at = 0;
  for (const { start, end, code: value } of ranges) {
    // The prose before it spends the budget first: one budget, in document order.
    prose(at, start);
    at = end;
    if (value === undefined) {
      const rawSlice = text.slice(start, end);
      const mdMatch = left > 0 ? /^\[([^\]\r\n]+)\]\(([^)\s]+)\)$/.exec(rawSlice) : null;
      const mdTarget = mdMatch
        ? parseProjectPageLink(mdMatch[2]) ?? (projectId ? relativeProjectPageTarget(mdMatch[2]!, projectId) : null)
        : null;
      const mdCommit = mdMatch && !mdTarget ? parseCommitLink(mdMatch[2]) : null;
      const mdSymbol = mdMatch && !mdTarget && !mdCommit ? parseSymbolLink(mdMatch[2]) : null;
      if (mdMatch && mdTarget) {
        left -= 1;
        parts.push(<MarkdownPathLink key={`m${start}`} href={projectPageRefHref(mdTarget)}>{mdMatch[1]!.trim()}</MarkdownPathLink>);
      } else if (mdMatch && mdCommit) {
        left -= 1;
        const resolved = !mdCommit.projectId && projectId ? { ...mdCommit, projectId } : mdCommit;
        parts.push(<MarkdownPathLink key={`m${start}`} href={commitRefHref(resolved)}>{mdMatch[1]!.trim()}</MarkdownPathLink>);
      } else if (mdMatch && mdSymbol) {
        left -= 1;
        const resolved = !mdSymbol.projectId && projectId ? { ...mdSymbol, projectId } : mdSymbol;
        parts.push(<MarkdownPathLink key={`m${start}`} href={symbolRefHref(resolved)}>{mdMatch[1]!.trim()}</MarkdownPathLink>);
      } else if (mdMatch && openableMarkdownTarget(mdMatch[2]!, mdMatch[1]!)) {
        // `[label](/abs/path)` or `[label](https://…)` in plain ticket text:
        // what chat draws for the same link, labelled with the author's label.
        left -= 1;
        parts.push(<MarkdownPathLink key={`m${start}`} href={addressPathOf(mdMatch[2]!)}>{mdMatch[1]!.trim()}</MarkdownPathLink>);
      } else {
        parts.push(<Fragment key={`k${start}`}>{rawSlice}</Fragment>);
      }
      continue;
    }
    const links = codeSpanReferences(value, left);
    if (!links.length) {
      const relativeTarget = left > 0 && projectId ? relativeProjectPageTarget(value, projectId) : null;
      if (relativeTarget) {
        left -= 1;
        parts.push(<MarkdownPathLink key={`c${start}`} href={projectPageRefHref(relativeTarget)}><code>{value}</code></MarkdownPathLink>);
        continue;
      }
      const agent = left > 0 && scope && bareCodeAgent(value);
      if (agent && resolveScopedReference(agent, scope)) {
        left -= 1;
        parts.push(<ReferenceAnchor key={`c${start}`} reference={{ ...agent, text: agent.value }}><code>{value}</code></ReferenceAnchor>);
        continue;
      }
      // A code span with no reference in it stays as written (or is shown as code).
      parts.push(code ? <code key={`k${start}`}>{value}</code> : <Fragment key={`k${start}`}>{text.slice(start, end)}</Fragment>);
      continue;
    }
    left -= links.length;
    const anchor = (link: CodeSpanLink, key: string, children: ReactNode) => link.ref
      ? <ReferenceAnchor key={key} reference={link.ref} projectId={projectId}>{children}</ReferenceAnchor>
      : <MarkdownPathLink key={key} href={link.url}>{children}</MarkdownPathLink>;
    if (links.length === 1 && value.slice(links[0].start, links[0].end) === value.trim()) {
      // Exactly one reference: that link, shown as code.
      parts.push(anchor(links[0], `c${start}`, <code>{value}</code>));
      continue;
    }
    // A longer span: still code, only its references link.
    const pieces: ReactNode[] = [];
    let from = 0;
    for (const link of links) {
      if (link.start > from) pieces.push(value.slice(from, link.start));
      pieces.push(anchor(link, `l${link.start}`, value.slice(link.start, link.end)));
      from = link.end;
    }
    if (from < value.length) pieces.push(value.slice(from));
    parts.push(<code key={`c${start}`}>{pieces}</code>);
  }
  prose(at, text.length);
  return <>{parts}</>;
}
