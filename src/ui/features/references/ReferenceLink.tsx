// A reference as something to click, on every surface: Markdown links that
// carry a reference (agent chats, channels, documents) and plain text that
// names one (comment entries, board card text). Opening goes through the
// reference's kind (one registry); it never replaces the view. A reference
// whose kind cannot open it here stays plain text.
import "./references.css";
import { Fragment, type MouseEvent, type ReactNode } from "react";
import type { LayoutPort } from "@/ports/layout/LayoutPort";
import { openTaskTab } from "@/plugin/taskDiscussionSideOpen";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { MarkdownPathLink } from "@/ui/features/chat/rendering/MarkdownPathLink";
import {
  REFERENCE_LINK_LIMIT,
  codeSpanReference,
  describeReference,
  openReference,
  referenceKind,
  registerReferenceKind,
  scanReferences,
  type Reference,
} from "./references";

// Core: a ticket opens its task in a right-panel tab of its own.
const ticket = referenceKind("ticket");
if (ticket) {
  registerReferenceKind({
    ...ticket,
    open(ref, context) {
      const layout = context.layout as LayoutPort | undefined;
      if (!layout) return false;
      openTaskTab(layout, ref.value);
      return true;
    },
  });
}

export function ReferenceLink({ reference, children }: { reference: Reference; children: ReactNode }) {
  const layout = useLayoutPortOptional();
  const openable = Boolean(referenceKind(reference.kind)?.open);
  if (!openable) return <>{children}</>;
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
        openReference(reference, layout ? { layout } : {});
      }}
    >
      {children}
    </button>
  );
}

/** Plain text with its references made clickable (everything else stays text). */
const CODE_SPAN = /`([^`\n]+)`/g;

/**
 * Plain text (a comment entry, board text) with its references clickable:
 * references in the prose, and a backticked span that is exactly one ticket,
 * absolute path or http(s) URL, shown as code. At most REFERENCE_LINK_LIMIT
 * links per text; everything else stays as written.
 */
export function ReferenceText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let left = REFERENCE_LINK_LIMIT;
  const prose = (from: number, to: number) => {
    const segment = text.slice(from, to);
    let at = 0;
    for (const span of scanReferences(segment, left)) {
      if (span.start > at) parts.push(<Fragment key={`t${from + at}`}>{segment.slice(at, span.start)}</Fragment>);
      parts.push(<ReferenceLink key={`r${from + span.start}`} reference={span.ref}>{span.ref.text}</ReferenceLink>);
      left -= 1;
      at = span.end;
    }
    if (at < segment.length) parts.push(<Fragment key={`t${from + at}`}>{segment.slice(at)}</Fragment>);
  };
  let at = 0;
  for (const match of text.matchAll(CODE_SPAN)) {
    const start = match.index ?? 0;
    const exact = codeSpanReference(match[1]);
    if (!exact) {
      // Any other code span is opaque: it stays as written, nothing in it links.
      prose(at, start);
      parts.push(<Fragment key={`k${start}`}>{match[0]}</Fragment>);
      at = start + match[0].length;
      continue;
    }
    // The prose before it spends the budget first: one budget, in document order.
    prose(at, start);
    const code = <code>{match[1]}</code>;
    if (left <= 0) parts.push(<Fragment key={`c${start}`}>{code}</Fragment>);
    else {
      parts.push(exact.ref && exact.ref.kind !== "path"
        ? <ReferenceLink key={`c${start}`} reference={exact.ref}>{code}</ReferenceLink>
        : <MarkdownPathLink key={`c${start}`} href={exact.url}>{code}</MarkdownPathLink>);
      left -= 1;
    }
    at = start + match[0].length;
  }
  prose(at, text.length);
  return <>{parts}</>;
}
