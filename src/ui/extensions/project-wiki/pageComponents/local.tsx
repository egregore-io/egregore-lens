import { PAGE_CORE_PROVIDER, pageComponentRegistry, type PageComponentDefinition } from "./registry";

export const HANDOFF_EXAMPLE = `<PageComponent name="Handoff" version="1" source="page" inputs="agent,task">
  <BottomLine text="{{agent}} owns {{task}}." />
  <StageTrack />
</PageComponent>

<Local name="Handoff" version="1" agent="Reviewer" task="the reader" />`;

const local: PageComponentDefinition[] = [
  { tag: "PageComponent", provider: PAGE_CORE_PROVIDER, label: "Page component", group: "Lens core",
    insertTemplate: HANDOFF_EXAMPLE, props: [], drawsNothing: () => true, render: () => null },
  { tag: "Local", provider: PAGE_CORE_PROVIDER, label: "Local instance", group: "Lens core",
    props: [], render: ({node, context}) =>
      node.selfClosing && node.children.length && node.children.every(child => child.type === "component" &&
        child.selfClosing && (child.tag === "BottomLine" || child.tag === "StageTrack"))
        ? <section aria-label={node.props.name}>{context.renderChildren(node)}</section>
        : <p>Page component unavailable.</p> },
];

export function registerLocalComponents(registry = pageComponentRegistry) {
  for (const definition of local) if (!registry.get(definition.tag)) registry.register(definition);
}
