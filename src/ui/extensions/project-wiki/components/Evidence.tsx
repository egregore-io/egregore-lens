import { Fragment } from "react";
import { ArrowRight } from "lucide-react";
import { ReferenceAnchor, referenceFor } from "@/ui/extensions/host";
import type { PageComponentRenderProps } from "../pageComponents/registry";
import type { PageComponentNode } from "../pageFormat/types";
import "../components.css";

export function TicketBlock({ node }: PageComponentRenderProps) {
  const ref = referenceFor(node.props.id?.trim() ?? "");
  return ref?.kind === "ticket" ? <ReferenceAnchor reference={ref}>{ref.text}</ReferenceAnchor>
    : <p role="alert">Give Ticket an id such as T-24.</p>;
}

// These blocks contain data, never executable diagram source or HTML.
function lines(node: PageComponentNode) {
  return node.children.flatMap((child) => child.type === "markdown" ? child.markdown.split(/\r?\n/) : []);
}

export function Flowchart({ node }: PageComponentRenderProps) {
  return <div className="lens-page-flow">{lines(node).filter(Boolean).map((line, index) => (
    <div key={index}>{line.split(/\s*(?:->|→)\s*/).map((label, step) => (
      <Fragment key={step}>{step ? <ArrowRight aria-label="then" size={16} /> : null}<span>{label}</span></Fragment>
    ))}</div>
  ))}</div>;
}

export function Timeline({ node }: PageComponentRenderProps) {
  return <ol className="lens-page-timeline">{lines(node).filter(Boolean).map((line, index) => {
    const [stamp, ...event] = line.split("|");
    return <li key={index}><strong>{stamp}</strong>{event.join("|")}</li>;
  })}</ol>;
}

export function DiffLines({ lines }: { lines: readonly string[] }) {
  return <pre className="lens-page-diff">{lines.map((line, index) => (
    <span key={index} data-sign={line[0]}>{line}{"\n"}</span>
  ))}</pre>;
}

export function PageDiff({ node }: PageComponentRenderProps) {
  return <DiffLines lines={lines(node)} />;
}

export function CodeTrace({ node, context }: PageComponentRenderProps) {
  const { source, path, start, end } = node.props;
  return <div className="lens-page-trace"><code>{source ? source + " / " : ""}{path} · L{start}–{end}</code>
    {context.renderChildren(node)}
  </div>;
}
