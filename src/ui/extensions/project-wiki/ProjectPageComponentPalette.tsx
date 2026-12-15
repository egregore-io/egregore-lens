// The palette only inserts checked project fragments and declared tags.
import { useState } from "react";
import { Plus, Puzzle } from "lucide-react";
import { ComponentProposal } from "./ComponentProposal";
import {
  PAGE_CORE_PROVIDER,
  PAGE_KNOWN_PLUGINS,
  pageComponentAllowed,
  pagePluginLabel,
  usePageComponentRegistry,
  type PageComponentDefinition,
} from "./pageComponents/registry";

export function ProjectPageComponentPalette({
  plugins,
  projectId,
  onInsertSource,
  onInsert,
  onAddPlugin,
  disabled = false,
}: {
  /** The page's declared plugins, read from the source as it is now. */
  plugins: readonly string[];
  projectId: string;
  onInsertSource(source:string):void;
  onInsert(definition: PageComponentDefinition): void;
  onAddPlugin(pluginId: string): void;
  disabled?: boolean;
}) {
  const registry = usePageComponentRegistry();
  const [adding, setAdding] = useState(false);

  const [query, setQuery] = useState("");
  const all = registry.list().filter(item => item.tag !== "Local");
  const typed = query.trim().replace(/^:::/, "").toLowerCase();
  const handles = all.filter(item => item.tag.startsWith("lens.plugins."));
  const allowed = all.filter((definition) => pageComponentAllowed(definition, plugins) &&
    (!typed || definition.tag.toLowerCase().includes(typed) || definition.label.toLowerCase().includes(typed)));
  const groups = new Map<string, PageComponentDefinition[]>();
  for (const definition of allowed) {
    const list = groups.get(definition.group) ?? [];
    list.push(definition);
    groups.set(definition.group, list);
  }
  // Core first, then the page's plugins in the order they are declared.
  const order = (group: string) => {
    const provider = groups.get(group)?.[0]?.provider ?? "";
    if (provider === PAGE_CORE_PROVIDER) return -1;
    const at = plugins.indexOf(provider);
    return at < 0 ? plugins.length : at;
  };
  const sortedGroups = [...groups.keys()].sort((left, right) => order(left) - order(right) || left.localeCompare(right));
  const providers = new Set(all.map((definition) => definition.provider));
  const addable = [...new Set([...PAGE_KNOWN_PLUGINS.filter(id => !providers.has("lens." + id)), ...providers])].filter(
    (id) => id !== PAGE_CORE_PROVIDER && !plugins.includes(id),
  );

  return (
    <aside className="lens-page-palette" aria-label="Insert component">
      <span className="lens-page-palette-title">Insert component</span>
      {handles.length > 0 && (
        <input type="search" className="lens-input" placeholder="Find a component" aria-label="Find a component"
          value={query} disabled={disabled} onChange={event => setQuery(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key === "Enter" && typed && allowed.length === 1) {
              event.preventDefault();
              onInsert(allowed[0]);
              setQuery("");
            }
          }} />
      )}
      {sortedGroups.length ? (
        sortedGroups.map((group) => (
          <div key={group} className="lens-page-palette-group" role="group" aria-label={group}>
            <span className="lens-page-palette-group-label">{group}</span>
            {groups.get(group)!.map((definition) => (
              <button
                key={definition.tag}
                type="button"
                className="lens-page-palette-item"
                disabled={disabled}
                title={`Insert ${definition.label} at the cursor`}
                onClick={() => onInsert(definition)}
              >
                {definition.tag.startsWith("lens.plugins.") ? `:::${definition.tag}` : `<${definition.tag}>`}
              </button>
            ))}
          </div>
        ))
      ) : (
        <p className="lens-page-palette-empty">{typed ? "No matching components on this page." : "No components are loaded for this page yet."}</p>
      )}
      <div className="lens-page-palette-group" role="group" aria-label="More">
        <span className="lens-page-palette-group-label">More</span>
        <button
          type="button"
          className="lens-page-palette-item"
          aria-expanded={adding}
          disabled={disabled}
          onClick={() => setAdding((open) => !open)}
        >
          <Plus aria-hidden="true" className="lens-page-icon" />
          Add a plugin
        </button>
        {adding ? (
          <div className="lens-page-palette-plugins" role="group" aria-label="Plugins to add">
            {addable.length ? (
              addable.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="lens-page-palette-item"
                  disabled={disabled}
                  title={`Add ${pagePluginLabel(id)} to this page's plugins`}
                  onClick={() => {
                    onAddPlugin(id);
                    setAdding(false);
                  }}
                >
                  <Puzzle aria-hidden="true" className="lens-page-icon" />
                  {pagePluginLabel(id)}
                </button>
              ))
            ) : (
              <p className="lens-page-palette-empty">Every plugin Lens knows is already on this page.</p>
            )}
          </div>
        ) : null}
        <ComponentProposal key={projectId} projectId={projectId} plugins={plugins} insert={onInsertSource} disabled={disabled} />
      </div>
    </aside>
  );
}
