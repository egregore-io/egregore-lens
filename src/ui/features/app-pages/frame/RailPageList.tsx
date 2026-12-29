import { Fragment, useState } from "react";
import { Search, X } from "lucide-react";
import { Input } from "@/ui/design/primitives/controls";
import { RailHeading, RailLine, RailLines } from "@/plugin/railLines";
import type { PageListProps } from "./PageList";

/** The list of a page where it stands in the left rail: the same pages, search and groups in the look of the rail. */
export function RailPageList({ title, find, groups, search, foot }: PageListProps) {
  const [query, setQuery] = useState("");
  const asked = query.trim();
  const hits = asked ? search?.(asked) ?? [] : [];
  return (
    <RailLines label={title}>
      {search ? (
        <label className="lens-lr-find">
          <Search aria-hidden />
          <Input bare value={query} placeholder={find} aria-label={find} onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) { event.preventDefault(); event.stopPropagation(); setQuery(""); }
              if (event.key === "Enter" && hits[0]) { event.preventDefault(); setQuery(""); hits[0].onOpen(); }
            }} />
          {query ? <button type="button" aria-label="Clear the search" onClick={() => setQuery("")}><X aria-hidden /></button> : null}
        </label>
      ) : null}
      {asked ? <>
        {hits.map((hit) => (
          <RailLine
            key={hit.key}
            label={hit.label}
            icon={hit.icon}
            note={hit.page}
            testid={`settings-finder-hit-${hit.key}`}
            onOpen={() => { setQuery(""); hit.onOpen(); }}
          />
        ))}
        {hits.length ? null : <p className="lens-lr-say">Nothing found for “{asked}”.</p>}
      </> : groups.map((group) => {
        const startsFeatured = Boolean(group.items[0]?.featured);
        return (
          <div key={group.id} data-group={group.id}>
            {group.label && !startsFeatured ? <RailHeading>{group.label}</RailHeading> : null}
            {group.items.map((item, index) => {
              const branch = item.indented
                ? group.items[index + 1]?.indented
                  ? "middle"
                  : "end"
                : undefined;
              return (
                <Fragment key={item.id}>
                  <RailLine
                    label={item.label}
                    subtitle={item.subtitle}
                    featured={item.featured}
                    icon={item.indented ? undefined : item.icon}
                    note={item.note}
                    current={item.current}
                    indented={item.indented}
                    branch={branch}
                    testid={item.testid}
                    onOpen={item.onOpen}
                  />
                  {item.featured ? <hr className="lens-lr-sep" /> : null}
                </Fragment>
              );
            })}
          </div>
        );
      })}
      {foot ? <p className="lens-lr-say">{foot}</p> : null}
    </RailLines>
  );
}
