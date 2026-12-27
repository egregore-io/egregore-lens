import { Search, X } from "lucide-react";
import { whenOpened } from "@/ui/features/explorer/list/recentFiles";
import { ListRow, RowEnd } from "@/ui/workbench/listPane/ListRow";
import { AddressField } from "./AddressField";
import { hostOf } from "./SiteHost";
import { SiteMark } from "./SiteMark";
import { clearVisitedSites, forgetSite, useSitePlaces } from "./sitePlaces";
import type { LocalSite } from "./useLocalSites";

const VISITED_SHOWN = 8;

/** The new page: one field, what runs on this computer, and where the person was last. */
export function BrowserStart({ focused, local, onGo, onLeave }: {
  focused: boolean;
  local: readonly LocalSite[];
  onGo: (url: string) => void;
  /** Escape, back to the site that was open. */
  onLeave?: () => void;
}) {
  const { visited } = useSitePlaces();
  return (
    <div className="browser-start-page">
      <h2>Where to?</h2>
      <AddressField label="Where to?" focused={focused} className="browser-start-field" onGo={onGo}
        onLeave={onLeave ? (byKey) => { if (byKey) onLeave(); } : undefined}>
        <Search aria-hidden="true" />
      </AddressField>
      {local.length ? (
        <section aria-label="On this computer">
          <h3>On this computer</h3>
          {local.map(({ url, title, by }) => (
            <ListRow key={url} icon={<SiteMark url={url} title={title} />} name={title}
              notes={<><small>{hostOf(url)}</small><small className="site-when">Started by {by}</small></>}
              button={{ title: url, onClick: () => onGo(url) }} />
          ))}
        </section>
      ) : null}
      {visited.length ? (
        <section aria-label="Last visited">
          <h3>Last visited <button type="button" onClick={clearVisitedSites}>Clear</button></h3>
          {visited.slice(0, VISITED_SHOWN).map(({ url, title, at }) => (
            <ListRow key={url} icon={<SiteMark url={url} title={title} />} name={title}
              notes={<><small>{hostOf(url)}</small><small className="site-when">{whenOpened(at)}</small></>}
              end={<RowEnd label={`Forget ${title}`} onClick={() => forgetSite(url)}><X aria-hidden="true" /></RowEnd>}
              button={{ title: `${title}\n${url}`, onClick: () => onGo(url) }} />
          ))}
        </section>
      ) : null}
    </div>
  );
}
