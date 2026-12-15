import { pageComponentRegistry, type PageComponentDefinition, type PageComponentRegistry,
  type PageComponentRenderProps } from "./registry";
import "./documentExamples.css";

// These are read-only document illustrations. Even in preview, they have no
// account, network, plugin, navigation or session capabilities.
function validText(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && [...value].length <= limit &&
    !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
}

function readArray(raw: string): unknown[] | null {
  if (typeof raw !== "string" || new TextEncoder().encode(raw).length > 16384) return null;
  try {
    const data: unknown = JSON.parse(raw);
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function propsMatch({ node, page }: PageComponentRenderProps, provider: string, names: string[]) {
  return page.frontmatter.plugins.includes(provider) && node.selfClosing && !node.children.length &&
    Object.keys(node.props).length === names.length &&
    names.every(name => Object.prototype.hasOwnProperty.call(node.props, name));
}

function Invalid() {
  return <span className="nerve-document-example-invalid">Check the component in the Markdown source.</span>;
}

function Steps(input: PageComponentRenderProps) {
  if (!propsMatch(input, "NerveCenter", ["items"])) return <Invalid />;
  const items = readArray(input.node.props.items);
  if (!items?.length || items.length > 32 ||
      !items.every((item): item is [string, string] => Array.isArray(item) && item.length === 2 &&
        validText(item[0], 120) && validText(item[1], 1024))) return <Invalid />;
  return <ol className="nerve-document-steps">
    {items.map(([title, body], i) => <li key={i}><b>{title}</b><p>{body}</p></li>)}
  </ol>;
}

function Reference(input: PageComponentRenderProps) {
  const { title, section } = input.node.props;
  if (!propsMatch(input, "NerveCenter", ["title", "section"]) ||
      !validText(title, 240) || !validText(section, 80)) return <Invalid />;
  const ticket = title.match(/\bT-[1-9]\d*\b/)?.[0];
  return <div className="nerve-document-reference">
    <small>{section}{ticket && " · " + ticket}</small><b>{title}</b>
  </div>;
}

function IdentityMap(input: PageComponentRenderProps) {
  const { example, sessions } = input.node.props;
  if (!propsMatch(input, "Nexus", ["example", "sessions"]) ||
      input.page.frontmatter.raw.example !== "true" || !validText(example, 80)) return <Invalid />;
  const labels = readArray(sessions);
  if (labels?.length !== 2 || !labels.every((label): label is string => validText(label, 80))) return <Invalid />;
  return <div className="nerve-document-identity" role="group" aria-label="Example session handoff">
    <div><span>{labels[0]}</span><strong>Claude</strong></div>
    <div className="nerve-document-identity-name">{example}</div>
    <div><span>{labels[1]}</span><strong>Codex</strong></div>
  </div>;
}

const definitions: readonly PageComponentDefinition[] = [
  {
    tag: "NerveCenter.Steps", provider: "NerveCenter", group: "Nerve Center", label: "Steps",
    props: [{ name: "items", type: "string", required: true }],
    insertTemplate: '<NerveCenter.Steps items={[["Step title", "Instructions"]]} />',
    render: Steps,
  },
  {
    tag: "NerveCenter.Reference", provider: "NerveCenter", group: "Nerve Center", label: "Document reference",
    props: [{ name: "title", type: "string", required: true }, { name: "section", type: "string", required: true }],
    insertTemplate: '<NerveCenter.Reference title={"Related page"} section={"Plans"} />',
    render: Reference,
  },
  {
    tag: "Nexus.IdentityMap", provider: "Nexus", group: "Nexus", label: "Identity map (example)",
    props: [{ name: "example", type: "string", required: true }, { name: "sessions", type: "string", required: true }],
    insertTemplate: '<Nexus.IdentityMap example={"Agent"} sessions={["Session A", "Session B"]} />',
    render: IdentityMap,
  },
];

export function registerDocumentExamples(registry: PageComponentRegistry = pageComponentRegistry): () => void {
  const undo = definitions.filter(definition => !registry.get(definition.tag))
    .map(definition => registry.register(definition));
  return () => undo.forEach(unregister => unregister());
}
