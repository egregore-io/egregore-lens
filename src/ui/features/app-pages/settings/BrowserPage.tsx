import { SEARCH_ENGINES, useSearchEngine, writeSearchEngine, type SearchEngineId } from "@/ui/features/browser/searchEngine";
import { clearVisitedSites, useSitePlaces } from "@/ui/features/browser/sitePlaces";
import { Button } from "@/ui/design/primitives";
import { SelectRow, SettingRow, SettingsGroup, useRowWords } from "./controls";
import "./nativePanels.css";

export function BrowserPage() {
  const engine = useSearchEngine();
  const { visited } = useSitePlaces();
  const words = useRowWords("last-visited-sites");
  return (
    <div className="lens-native-panels">
      <SettingsGroup title="Search">
        <SelectRow
          label="Search engine"
          hint="Words typed in the address field go there when you press Enter. Nothing is sent while you type."
          value={engine}
          options={SEARCH_ENGINES.map(({ id, name }) => ({ value: id, label: name }))}
          onChange={(id) => writeSearchEngine(id as SearchEngineId)}
        />
      </SettingsGroup>
      <SettingsGroup title="Visited sites">
        <SettingRow label="Last visited sites" hint="Kept only on this computer. Pinned sites stay when you clear them.">
          {words && !visited.length ? "None" : <Button type="button" variant="ghost" size="sm" disabled={!visited.length} onClick={clearVisitedSites}>
            {visited.length ? "Clear" : "Nothing kept"}
          </Button>}
        </SettingRow>
      </SettingsGroup>
    </div>
  );
}
