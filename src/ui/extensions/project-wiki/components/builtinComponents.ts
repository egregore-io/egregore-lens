import {
  PAGE_CORE_PROVIDER,
  pageComponentRegistry,
  type PageComponentDefinition,
  type PageComponentRegistry,
} from "../pageComponents/registry";
import { DecisionBlock } from "./DecisionBlock";
import { CodeTrace, Flowchart, PageDiff, TicketBlock, Timeline } from "./Evidence";

export const BUILTIN_PAGE_COMPONENTS: readonly PageComponentDefinition[] = [
  {
    tag: "Ticket", provider: "action-board", group: "Action Board", label: "Ticket",
    props: [{ name: "id", type: "ticket-ref", required: true, label: "Ticket" }],
    render: TicketBlock, insertTemplate: '<Ticket id="T-1" />',
  },
  {
    tag: "Decision", provider: "action-board", group: "Action Board", label: "Decision", mode: "action",
    props: [{ name: "id", type: "decision-ref", required: true, label: "Decision" }],
    render: DecisionBlock, insertTemplate: '<Decision id="D-1" />',
  },
  {
    tag: "Flowchart", provider: PAGE_CORE_PROVIDER, group: "Evidence", label: "Flowchart",
    props: [], render: Flowchart,
    insertTemplate: "<Flowchart>Request -> Validation -> Response</Flowchart>",
  },
  {
    tag: "Timeline", provider: PAGE_CORE_PROVIDER, group: "Evidence", label: "Timeline",
    props: [], render: Timeline,
    insertTemplate: "<Timeline>09:00 | First report\n09:20 | Resolved</Timeline>",
  },
  {
    tag: "Diff", provider: PAGE_CORE_PROVIDER, group: "Evidence", label: "Diff",
    props: [], render: PageDiff,
    insertTemplate: "<Diff>\n- Before\n+ After\n</Diff>",
  },
  {
    tag: "CodeTrace", provider: PAGE_CORE_PROVIDER, group: "Evidence", label: "Code trace",
    props: [
      { name: "source", type: "string", label: "Repository" },
      { name: "path", type: "string", required: true, label: "File" },
      { name: "start", type: "number", required: true, label: "First line" },
      { name: "end", type: "number", required: true, label: "Last line" },
    ],
    render: CodeTrace, insertTemplate: '<CodeTrace path="" start="1" end="1" />',
  },
];

export function registerPageComponents(registry: PageComponentRegistry = pageComponentRegistry): () => void {
  const undo = BUILTIN_PAGE_COMPONENTS.filter((definition) => registry.get(definition.tag) !== definition)
    .map((definition) => registry.register(definition));
  return () => undo.forEach((unregister) => unregister());
}
