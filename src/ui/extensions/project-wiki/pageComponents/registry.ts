// Page component registry (iteration 6, T-808): the host-internal list of components a
// Nerve Center page can use, keyed by tag. Part A registers built-ins (Lens core),
// Action Board and decisions here (lane A5's builtinComponents.ts). Part B adds a
// manifest `pageComponents` contribution that feeds the same registry; until then
// nothing here is declared in a plugin manifest.
//
// Lane A3 owns this file after the scaffold.
import { createContext, createElement, useContext, type ComponentType, type ReactNode } from "react";
import type { PageComponentNode, ParsedPage } from "../pageFormat/types";

/** A prop the palette and the source view can describe. Values on the page are always strings. */
export type PageComponentPropDescriptor = Readonly<{
  name: string;
  type: "string" | "boolean" | "number" | "enum" | "ticket-ref" | "decision-ref" | "range";
  /** For type "enum": the allowed values. */
  values?: readonly string[];
  required?: boolean;
  label?: string;
  description?: string;
}>;

/** What the host hands every page component besides its node and page. */
export type PageComponentContext = Readonly<{
  /** "read" on the page, "edit" in the source/preview. */
  mode: "read" | "edit";
  /** Absolute path of the page file (comment subject `file`). */
  pagePath: string;
  /** The page's slug in its project. */
  pageSlug: string;
  /** Renders the node's children with the same registry (for `<TicketClose><MessagePM/></TicketClose>`). */
  renderChildren(node: PageComponentNode): ReactNode;
}>;

export type PageComponentRenderProps = Readonly<{
  node: PageComponentNode;
  page: ParsedPage;
  projectId: string;
  context: PageComponentContext;
}>;

export type PageComponentDefinition = Readonly<{
  /**
   * Stable id, plugin-namespaced (e.g. "action-board.ticket-close"). Matches the future
   * manifest `contributes.pageComponents[].id` (vector's contract note); defaults to
   * `${provider}.${tag}` (see pageComponentId).
   */
  id?: string;
  /** The tag on the page, e.g. "TicketClose". Unique across the registry. */
  tag: string;
  /** Plugin id that provides it, as named in a page's `plugins:` line ("lens-core" needs no declaration). */
  provider: string;
  /** Palette label. */
  label: string;
  /** Palette group, e.g. "Lens core", "Action Board", "Nexus", "CLI Manager". */
  group: string;
  props: readonly PageComponentPropDescriptor[];
  render: ComponentType<PageComponentRenderProps>;
  /** Source inserted from the palette, e.g. `<TicketClose id="" allowNote />`. Defaults to `<Tag />`. */
  insertTemplate?: string;
  /**
   * "read" only shows data; "action" can change records (close a ticket, answer a
   * decision). Matches the future manifest `mode`; defaults to "read".
   */
  mode?: "read" | "action";
  /**
   * True when this tag draws nothing where it stands on this page (the later
   * <TicketClose> tags of a run: the first one draws the whole run). The page then
   * draws no block frame, comment button or placeholder for it; the components
   * outline still names it.
   */
  drawsNothing?(input: Readonly<{ node: PageComponentNode; page: ParsedPage }>): boolean;
}>;

/** The provider id core components use; a page never has to declare it. */
export const PAGE_CORE_PROVIDER = "lens-core";

/**
 * Names Owner sees for the plugin ids a page's `plugins:` line uses. An id not listed
 * here shows as written. Part B's manifest contributions can add to it.
 */
const PAGE_PLUGIN_LABELS: Record<string, string> = {
  [PAGE_CORE_PROVIDER]: "Lens core",
  "action-board": "Action Board",
  nexus: "Nexus",
  "cli-proxy": "CLI Manager",
  "cli-manager": "CLI Manager",
};

/** The plugins a page can add from the palette, in palette order (C-050). */
export const PAGE_KNOWN_PLUGINS: readonly string[] = ["action-board", "nexus", "cli-proxy"];

/** "action-board" → "Action Board"; an unknown id as written. */
export function pagePluginLabel(id: string): string {
  return PAGE_PLUGIN_LABELS[id] ?? id;
}

/** The component's stable id: its own, else `${provider}.${tag}`. */
export function pageComponentId(definition: Pick<PageComponentDefinition, "id" | "provider" | "tag">): string {
  return definition.id || `${definition.provider}.${definition.tag}`;
}

/** True when a page that declares `plugins` may render or insert this component (C-046). */
export function pageComponentAllowed(
  definition: Pick<PageComponentDefinition, "provider">,
  plugins: readonly string[],
): boolean {
  return definition.provider === PAGE_CORE_PROVIDER || plugins.includes(definition.provider);
}

type JsonSchema = Record<string, unknown>;

/**
 * The component's props as a JSON Schema (Draft 2020-12, additionalProperties: false),
 * the shape the future manifest `propsSchema` takes. Values on a page are strings, so
 * each type is a string with a pattern or enum; `ticket-ref`/`decision-ref` match
 * T-123 / D-123.
 */
export function pagePropsJsonSchema(props: readonly PageComponentPropDescriptor[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  for (const prop of props) {
    const base: JsonSchema = { type: "string" };
    if (prop.label) base.title = prop.label;
    if (prop.description) base.description = prop.description;
    if (prop.type === "boolean") base.enum = ["true", "false"];
    if (prop.type === "number") base.pattern = "^-?\\d+(\\.\\d+)?$";
    if (prop.type === "enum") base.enum = [...(prop.values ?? [])];
    if (prop.type === "ticket-ref") base.pattern = "^[A-Z][A-Z0-9]*-\\d+$";
    if (prop.type === "decision-ref") base.pattern = "^D-\\d+$";
    if (prop.type === "range") base["x-lens-type"] = "range";
    properties[prop.name] = base;
  }
  const required = props.filter((prop) => prop.required).map((prop) => prop.name);
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

/** The source the palette inserts for a component. */
export function pageComponentInsertSource(definition: Pick<PageComponentDefinition, "tag" | "insertTemplate">): string {
  return definition.insertTemplate || `<${definition.tag} />`;
}

export type PageComponentRegistry = Readonly<{
  register(definition: PageComponentDefinition): () => void;
  get(tag: string): PageComponentDefinition | undefined;
  list(filterPlugins?: readonly string[]): PageComponentDefinition[];
}>;

/** A fresh, empty registry (tests and previews use their own). */
export function createPageComponentRegistry(): PageComponentRegistry {
  const byTag = new Map<string, PageComponentDefinition>();
  return {
    register(definition) {
      const tag = definition.tag.trim();
      if (!tag) throw new Error("A page component needs a tag.");
      const existing = byTag.get(tag);
      if (existing && existing !== definition) {
        throw new Error(`Page component <${tag}> is already registered by ${existing.provider}.`);
      }
      byTag.set(tag, definition);
      return () => {
        if (byTag.get(tag) === definition) byTag.delete(tag);
      };
    },
    get(tag) {
      return byTag.get(tag);
    },
    list(filterPlugins) {
      const all = [...byTag.values()];
      const allowed = filterPlugins ? new Set(filterPlugins) : null;
      return (allowed ? all.filter((entry) => entry.provider === PAGE_CORE_PROVIDER || allowed.has(entry.provider)) : all)
        .sort((left, right) => left.group.localeCompare(right.group) || left.label.localeCompare(right.label));
    },
  };
}

/** The app's registry. Starts empty; built-ins register into it. */
export const pageComponentRegistry = createPageComponentRegistry();

/** Register into the app registry. Returns an unregister function. Throws on a duplicate tag. */
export function registerPageComponent(definition: PageComponentDefinition): () => void {
  return pageComponentRegistry.register(definition);
}

/** The component for a tag, or undefined (the page renders a "missing plugin" placeholder). */
export function getPageComponent(tag: string): PageComponentDefinition | undefined {
  return pageComponentRegistry.get(tag);
}

/**
 * Every registered component, sorted by group then label. With `filterPlugins` (a page's
 * `plugins:` line), only core components and those whose provider is listed.
 */
export function listPageComponents(filterPlugins?: readonly string[]): PageComponentDefinition[] {
  return pageComponentRegistry.list(filterPlugins);
}

const PageComponentRegistryContext = createContext<PageComponentRegistry>(pageComponentRegistry);

/** Swap the registry for a subtree (tests, previews). The app needs no provider. */
export function PageComponentRegistryProvider({
  registry,
  children,
}: {
  registry: PageComponentRegistry;
  children?: ReactNode;
}) {
  return createElement(PageComponentRegistryContext.Provider, { value: registry }, children);
}

/** The registry the render path should read. */
export function usePageComponentRegistry(): PageComponentRegistry {
  return useContext(PageComponentRegistryContext);
}
