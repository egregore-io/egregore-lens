import {
  orderedPactChildrenForDisplay,
  pactAttributeEntries,
  pactCycleTone,
  pactElementName,
  pactNameColor,
  pactNodeKey,
  summarizePactNode,
} from "./ContextExplorerSurface.helpers";

export function PactXmlNode({
  expandAll,
  node,
  depth,
  root = false,
}: {
  expandAll: boolean;
  node: Record<string, unknown>;
  depth: number;
  root?: boolean;
}) {
  const name = pactElementName(node, root);
  const attrs = pactAttributeEntries(node);
  const children = orderedPactChildrenForDisplay(
    Array.isArray(node.children) ? node.children : [],
  );
  const content = typeof node.content === "string" ? node.content : "";
  const org = typeof node.org === "string" ? node.org : "";
  const truncatedChildren =
    typeof node.children_truncated === "number" ? node.children_truncated : 0;
  const hasBody =
    children.length > 0 || Boolean(content) || Boolean(org) || truncatedChildren > 0;
  const color = pactNameColor(name);
  const cycleTone = pactCycleTone(node.cycle);
  const summaryMeta = summarizePactNode(
    node,
    children.length,
    content,
    org,
    truncatedChildren,
  );
  const paddingLeft = depth * 14;

  if (!hasBody) {
    return (
      <div
        className={`whitespace-nowrap rounded border-l px-1 py-0.5 hover:bg-accent/30 ${cycleTone.border}`}
        style={{ paddingLeft }}
      >
        <span className="text-muted-foreground">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="text-muted-foreground"> /&gt;</span>
        {cycleTone.label && (
          <span className={`ml-2 rounded px-1 text-[10px] ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
      </div>
    );
  }

  return (
    <details
      className={`group rounded border-l ${cycleTone.border}`}
      open={expandAll || depth < 2}
    >
      <summary
        className="cursor-pointer list-none whitespace-nowrap rounded px-1 py-0.5 hover:bg-accent/30"
        style={{ paddingLeft }}
      >
        <span className="mr-1 inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="text-muted-foreground">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="text-muted-foreground">&gt;</span>
        {cycleTone.label && (
          <span className={`ml-2 rounded px-1 text-[10px] ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
        {summaryMeta && (
          <span className="ml-2 text-[10px] text-muted-foreground">
            {summaryMeta}
          </span>
        )}
      </summary>
      <div className="py-0.5">
        {org && (
          <PactTextBlock depth={depth + 1} name="Org" text={org} />
        )}
        {content && (
          <PactContentBlock depth={depth + 1} text={content} />
        )}
        {children.map((child, index) => {
          if (!child || typeof child !== "object") {
            return null;
          }
          return (
            <PactXmlNode
              key={pactNodeKey(child as Record<string, unknown>, index)}
              expandAll={expandAll}
              node={child as Record<string, unknown>}
              depth={depth + 1}
            />
          );
        })}
        {truncatedChildren > 0 && (
          <div
            className="px-1 py-0.5 text-muted-foreground"
            style={{ paddingLeft: (depth + 1) * 14 }}
          >
            &lt;!-- {truncatedChildren} children omitted from snapshot --&gt;
          </div>
        )}
      </div>
      <div
        className="whitespace-nowrap px-1 py-0.5"
        style={{ paddingLeft }}
      >
        <span className="text-muted-foreground">&lt;/</span>
        <span className={color}>{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
    </details>
  );
}

export function PactAttrList({ attrs }: { attrs: Array<[string, string]> }) {
  if (attrs.length === 0) return null;
  return (
    <>
      {attrs.map(([key, value]) => (
        <span key={key}>
          {" "}
          <span className="text-amber-300/90">{key}</span>
          <span className="text-muted-foreground">=</span>
          <span className="text-emerald-300/90">"{value}"</span>
        </span>
      ))}
    </>
  );
}

export function PactTextBlock({
  depth,
  name,
  text,
}: {
  depth: number;
  name: string;
  text: string;
}) {
  const paddingLeft = depth * 14;
  return (
    <div className="py-0.5">
      <div className="whitespace-nowrap px-1" style={{ paddingLeft }}>
        <span className="text-muted-foreground">&lt;</span>
        <span className="text-sky-300">{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
      <pre
        className="overflow-x-auto whitespace-pre-wrap px-1 text-muted-foreground"
        style={{ paddingLeft: (depth + 1) * 14 }}
      >
        {text}
      </pre>
      <div className="whitespace-nowrap px-1" style={{ paddingLeft }}>
        <span className="text-muted-foreground">&lt;/</span>
        <span className="text-sky-300">{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
    </div>
  );
}

export function PactContentBlock({
  depth,
  text,
}: {
  depth: number;
  text: string;
}) {
  return (
    <pre
      className="overflow-x-auto whitespace-pre-wrap px-1 py-0.5 text-foreground/80"
      style={{ paddingLeft: depth * 14 }}
    >
      {text}
    </pre>
  );
}
