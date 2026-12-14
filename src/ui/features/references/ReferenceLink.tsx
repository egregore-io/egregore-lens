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
  useEffect,
  useRef,
  useState,
  useMemo,
  useSyncExternalStore,
} from "react";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { openReferenceOverlay } from "./chips/referenceOverlay";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { useLensRuntimeOptional, type LensRuntimeContract } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { MarkdownPathLink } from "@/ui/features/chat/rendering/MarkdownPathLink";
import { splitTrailingPathPunctuation } from "@/ui/features/chat/rendering/localFileLink";
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import { DiscussionChip } from "./chips/DiscussionChip";
import { DecisionChip, ScopedChip, TicketChip } from "./chips/kindChips";
import { QuestionReference } from "./chips/QuestionReference";
import { useReferenceScope } from "./ReferenceScope";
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
  // T-1154: Subscribe to this single reference's resolved entry rather than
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
  if (!entry) return <>{children}</>;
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
      const clean = typeof path === "string" ? path.replace(/\/+$/, "") : "";
      entry.value = clean.startsWith("/") ? clean : null;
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
  const absolute = `${home}/${reference.value.slice(2)}${reference.line ? `:${reference.line}` : ""}`;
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
  children,
}: {
  reference: Reference;
  trailingPunct?: string;
  children: ReactNode;
}) {
  if (isHomePath(reference)) return <HomePathLink reference={reference} trailingPunct={trailingPunct}>{children}</HomePathLink>;
  if (reference.kind === "path" || reference.kind === "address") {
    return (
      <MarkdownPathLink
        href={hrefForReference(reference)}
        {...(trailingPunct ? { "data-trailing-punct": trailingPunct } : {})}
      >
        {children}
      </MarkdownPathLink>
    );
  }
  return <ReferenceLink reference={reference}>{children}</ReferenceLink>;
}

const noSubscription = () => () => {};

/**
 * Plain text (a comment entry, board text) with its references clickable:
 * references in the prose, and the references inside a backticked span
 * (shown as code; a span that is exactly one reference or http(s) URL links
 * whole). At most REFERENCE_LINK_LIMIT links per text; everything else stays
 * as written. `code`: a backticked span with no reference in it is shown as
 * code too, without its backticks (a comment, as the description shows it);
 * it is still plain text, never HTML.
 */
export function ReferenceText({ text, code = false }: { text: string; code?: boolean }) {
  // A kind bound or unbound (a plugin activating) draws the text afresh.
  useSyncExternalStore(subscribeReferenceKinds, referenceKindsRevision, referenceKindsRevision);
  const scope = useReferenceScope();
  const ranges = useMemo(() => markdownCodeRanges(text), [text]);
  const hasBareName = scope && ranges.some(range => range.code && bareCodeAgent(range.code));
  useSyncExternalStore(hasBareName ? subscribeScopedReferences : noSubscription, scopedReferencesRevision, scopedReferencesRevision);
  const parts: ReactNode[] = [];
  let left = REFERENCE_LINK_LIMIT;
  const prose = (from: number, to: number) => {
    const segment = text.slice(from, to);
    let at = 0;
    for (const span of scanReferences(segment, left)) {
      if (span.start > at) parts.push(<Fragment key={`t${from + at}`}>{segment.slice(at, span.start)}</Fragment>);
      parts.push(<ReferenceAnchor key={`r${from + span.start}`} reference={span.ref}>{span.ref.text}</ReferenceAnchor>);
      left -= 1;
      at = span.end;
    }
    if (at < segment.length) parts.push(<Fragment key={`t${from + at}`}>{segment.slice(at)}</Fragment>);
  };
  let at = 0;
  for (const { start, end, code: value } of ranges) {
    // The prose before it spends the budget first: one budget, in document order.
    prose(at, start);
    at = end;
    if (value === undefined) {
      parts.push(<Fragment key={`k${start}`}>{text.slice(start, end)}</Fragment>);
      continue;
    }
    const links = codeSpanReferences(value, left);
    if (!links.length) {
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
      ? <ReferenceAnchor key={key} reference={link.ref}>{children}</ReferenceAnchor>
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
