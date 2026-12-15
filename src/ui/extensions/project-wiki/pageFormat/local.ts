import type { PageComponentNode, PageNode, PageParseError } from "./types";

const reserved = new Set(["name", "version", "inputs", "source"]);
const placeholder = /\{\{([a-z][a-z0-9_]{0,31})\}\}/g;
const text = (value: string) => value.trim().length > 0 && [...value].length <= 256 &&
  !/[<>{}\x60\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value);

// Verify the inert, one-line spelling independently of the legacy tag grammar.
function literal(node: PageComponentNode, line: string) {
  const source = line.trim();
  let rest = source.slice(1 + node.tag.length);
  const names = new Set<string>();
  while (true) {
    const next = /^[ \t]+([a-z][a-z0-9_]{0,31})[ \t]*=[ \t]*"([^"]*)"/.exec(rest);
    if (!next) break;
    if (names.has(next[1]) || node.props[next[1]] !== next[2]) return false;
    names.add(next[1]);
    rest = rest.slice(next[0].length);
  }
  return source.startsWith("<" + node.tag) && names.size === Object.keys(node.props).length &&
    rest.trim() === (node.selfClosing ? "/>" : ">");
}

type Definition = { inputs: string[]; parts: PageComponentNode[] };
function readDefinition(node: PageComponentNode, lines: string[]): Definition | null {
  const { props, children, range } = node;
  const inputs = props.inputs?.split(",").map(key => key.trim());
  if (node.selfClosing || props.source !== "page" || Object.keys(props).length !== 4 ||
      !inputs?.length || inputs.length > 8 || new Set(inputs).size !== inputs.length ||
      inputs.some(key => reserved.has(key) || !/^[a-z][a-z0-9_]{0,31}$/.test(key)) ||
      lines[range.endLine - 1].trim() !== "</PageComponent>" ||
      !children.length || children.length > 8 || children.length !== range.endLine - range.startLine - 1) return null;
  const parts: PageComponentNode[] = [];
  const used = new Set<string>();
  for (const child of children) {
    if (child.type !== "component" || !child.selfClosing || !literal(child, lines[range.startLine + parts.length])) return null;
    if (child.tag === "BottomLine") {
      const value = child.props.text;
      if (!value || Object.keys(child.props).length !== 1 || [...value].length > 256 ||
          value.includes("$" + "{") || !text(value.replace(placeholder, "x"))) return null;
      for (const match of value.matchAll(placeholder)) used.add(match[1]);
    } else if (child.tag !== "StageTrack" || Object.keys(child.props).length) return null;
    parts.push(child);
  }
  return inputs.length === used.size && inputs.every(key => used.has(key)) ? {inputs, parts} : null;
}

/** Resolve only text props, without reparsing author input or sharing names across pages. */
export function bindLocalComponents(nodes: PageNode[], lines: string[], errors: PageParseError[]) {
  const definitions = new Map<string, Definition>();
  for (const [index, node] of nodes.entries()) {
    if (node.type !== "component" || !["PageComponent", "Local"].includes(node.tag)) continue;
    const {name, version} = node.props;
    if (version === "1" && /^[A-Z][A-Za-z0-9]{0,47}$/.test(name || "") &&
        literal(node, lines[node.range.startLine - 1])) {
      if (node.tag === "PageComponent") {
        const definition = readDefinition(node, lines);
        if (definition && !definitions.has(name)) {
          definitions.set(name, definition);
          // Definition text stays in the source. Never render its children directly.
          nodes[index] = {...node, children: []};
          continue;
        }
      } else {
        const definition = definitions.get(name);
        if (node.selfClosing && definition && Object.keys(node.props).length === definition.inputs.length + 2 &&
            definition.inputs.every(key => Object.hasOwn(node.props, key) && text(node.props[key]))) {
          nodes[index] = {...node, children: definition.parts.map(part => ({
            ...part, range: node.range, props: part.tag === "StageTrack" ? part.props : {
              text: part.props.text.replace(placeholder, (_, key: string) => node.props[key]),
            },
          }))};
          continue;
        }
      }
    }
    const message = node.tag === "Local"
      ? "Use a previously defined page component with its exact version and text inputs."
      : "Define one version 1 page component with named inputs, BottomLine and optional StageTrack.";
    errors.push({code: "tag-invalid-props", message, range: node.range});
    nodes[index] = {type:"markdown", markdown: message, range: node.range};
  }
}
