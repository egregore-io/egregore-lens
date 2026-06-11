import {
  orderedPactChildrenForDisplay,
  pactAttributeEntries,
  pactCycleTone,
  pactElementName,
  pactNameColor,
  pactNodeKey,
  summarizePactNode,
} from "./analysis";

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
    children.length > 0 ||
    Boolean(content) ||
    Boolean(org) ||
    truncatedChildren > 0;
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
        className={`lens-explorer-pact-leaf ${cycleTone.border}`}
        style={{ paddingLeft }}
      >
        <span className="lens-explorer-pact-bracket">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="lens-explorer-pact-bracket"> /&gt;</span>
        {cycleTone.label && (
          <span className={`lens-explorer-pact-badge ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
      </div>
    );
  }

  return (
    <details
      className={`lens-explorer-pact-details ${cycleTone.border}`}
      open={expandAll || depth < 2}
    >
      <summary
        className="lens-explorer-pact-summary"
        style={{ paddingLeft }}
      >
        <span className="lens-explorer-pact-caret">›</span>
        <span className="lens-explorer-pact-bracket">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="lens-explorer-pact-bracket">&gt;</span>
        {cycleTone.label && (
          <span className={`lens-explorer-pact-badge ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
        {summaryMeta && (
          <span className="lens-explorer-pact-summary-meta">
            {summaryMeta}
          </span>
        )}
      </summary>
      <div className="lens-explorer-pact-inner">
        {org && <PactTextBlock depth={depth + 1} name="Org" text={org} />}
        {content && <PactContentBlock depth={depth + 1} text={content} />}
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
            className="lens-explorer-pact-omitted"
            style={{ paddingLeft: (depth + 1) * 14 }}
          >
            &lt;!-- {truncatedChildren} children omitted from snapshot --&gt;
          </div>
        )}
      </div>
      <div className="lens-explorer-pact-close" style={{ paddingLeft }}>
        <span className="lens-explorer-pact-bracket">&lt;/</span>
        <span className={color}>{name}</span>
        <span className="lens-explorer-pact-bracket">&gt;</span>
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
          <span className="lens-explorer-pact-attr-key">{key}</span>
          <span className="lens-explorer-pact-bracket">=</span>
          <span className="lens-explorer-pact-attr-val">"{value}"</span>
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
    <div className="lens-explorer-pact-text-block">
      <div className="lens-explorer-pact-text-tag-line" style={{ paddingLeft }}>
        <span className="lens-explorer-pact-bracket">&lt;</span>
        <span className="lens-explorer-token-system">{name}</span>
        <span className="lens-explorer-pact-bracket">&gt;</span>
      </div>
      <pre
        className="lens-explorer-pact-text-body"
        style={{ paddingLeft: (depth + 1) * 14 }}
      >
        {text}
      </pre>
      <div className="lens-explorer-pact-text-tag-line" style={{ paddingLeft }}>
        <span className="lens-explorer-pact-bracket">&lt;/</span>
        <span className="lens-explorer-token-system">{name}</span>
        <span className="lens-explorer-pact-bracket">&gt;</span>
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
      className="lens-explorer-pact-content-pre"
      style={{ paddingLeft: depth * 14 }}
    >
      {text}
    </pre>
  );
}
