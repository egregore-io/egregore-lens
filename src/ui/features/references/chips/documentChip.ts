import {
  ArrowLeftRight, Bug, ChartColumn, ClipboardCheck, ClipboardList, FileCheck2,
  FileCog, FileText, ListChecks, Microscope, PanelsTopLeft, Receipt, Scale, SearchCheck,
} from "lucide-react";
import { isMockupPath } from "@/ui/features/mockups/mockupPaths";

const documents = {
  repro: ["Repro", Bug],
  review: ["Review receipt", ClipboardCheck],
  spec: ["Spec", FileCog],
  plan: ["Plan", ListChecks],
  brief: ["Brief", FileText],
  close: ["Close brief", FileCheck2],
  report: ["Report", ChartColumn],
  decision: ["Decision", Scale],
  mockup: ["Mock-up", PanelsTopLeft],
  handoff: ["Handoff", ArrowLeftRight],
  receipt: ["Receipt", Receipt],
  research: ["Research", Microscope],
  rca: ["Root cause analysis", SearchCheck],
  log: ["Test log", ClipboardList],
} as const;

export type DocumentKind = keyof typeof documents | "file";

export type DocumentChipProps = {
  documentKind?: DocumentKind;
  verdict?: "PASS" | "HOLD";
  reviewer?: string;
  round?: number;
};

const folders = new Map<string, DocumentKind>([
  ["specs", "spec"], ["plans", "plan"], ["reports", "report"], ["briefs", "brief"],
  ["decisions", "decision"], ["research", "research"], ["reviews", "review"],
  ["handoffs", "handoff"], [".trisha-handoff", "handoff"],
]);

// Presentation hint only. Never probe a document for its type or infer a verdict,
// routing, completion or permissions from the name. Explicit metadata wins.
export function documentKindForPath(path: string): DocumentKind {
  if (isMockupPath(path)) return "mockup";
  const parts = path.toLowerCase().split(/[\\/]/);
  const name = parts.pop() ?? "";
  if (/(?:^|[-_])test[-_]log\.(?:log|txt|md)$/.test(name)) return "log";
  if (!/\.(?:mdx?|txt|pdf|rst)$/.test(name)) return "file";
  const stem = name.slice(0, name.lastIndexOf("."));
  if (/(?:^|[-_])close[-_]brief(?:$|[-_])/.test(stem)) return "close";
  const token = stem.match(/(?:^|[-_])(spec|plan|brief|report|decision|handoff|receipt|review|research|rca|repro|mockup)(?:$|[-_])/);
  if (token) return token[1] as DocumentKind;
  return folders.get(parts.at(-1) ?? "") ?? "file";
}

export function documentPresentation(path: string, props: DocumentChipProps) {
  const kind = props.documentKind ?? documentKindForPath(path);
  if (kind === "file") return null;
  const [description, icon] = documents[kind];
  const verdict = kind === "review" || kind === "receipt" ? props.verdict : undefined;
  const label = verdict ? [
    verdict,
    props.round ? `R${props.round}` : null,
    props.reviewer ? `@${props.reviewer.replace(/^@/, "")}` : null,
  ].filter(Boolean).join(" · ") : undefined;
  return { kind, description, icon, label, verdict };
}
