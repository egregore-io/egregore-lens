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
import {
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
export function ReferenceText({ text }: { text: string }) {
  const spans = scanReferences(text);
  if (!spans.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  for (const span of spans) {
    if (span.start > at) parts.push(<Fragment key={`t${at}`}>{text.slice(at, span.start)}</Fragment>);
    parts.push(<ReferenceLink key={`r${span.start}`} reference={span.ref}>{span.ref.text}</ReferenceLink>);
    at = span.end;
  }
  if (at < text.length) parts.push(<Fragment key={`t${at}`}>{text.slice(at)}</Fragment>);
  return <>{parts}</>;
}
