import {
  Search,
  Wrench,
} from "lucide-react";
import { Input, SkeletonList } from "@/ui/design/primitives";
import { AsyncListBoundary } from "@/ui/design/patterns";
import type { ScaffoldInfo } from "@/lib/types";
import type { ScaffoldSchema } from "@/ports";
import type { listPaneContributions } from "@/ui/workbench/protocol";
import { CatalogRow } from "../MarketplaceScaffoldViews";
import { CatalogSection } from "./CatalogWidgets";

export function ScaffoldsMarketplace({
  activeScaffolds,
  filteredScaffolds,
  loading,
  onAddScaffold,
  onOpenScaffold,
  onQueryChange,
  onRemoveScaffold,
  query,
  savingId,
  schemaById,
  surfaceById,
}: {
  activeScaffolds: Set<string>;
  filteredScaffolds: ScaffoldInfo[];
  loading: boolean;
  onAddScaffold: (scaffoldId: string) => void;
  onOpenScaffold: (scaffoldId: string) => void;
  onQueryChange: (query: string) => void;
  onRemoveScaffold: (scaffoldId: string) => void;
  query: string;
  savingId: string | null;
  schemaById: Map<string, ScaffoldSchema>;
  surfaceById: Map<string, ReturnType<typeof listPaneContributions>[number]>;
}) {
  return (
    <>
      <h1 className="lens-market-page-title">Scaffolds</h1>

      <div className="lens-market-search-bar">
        <div className="lens-market-search-field">
          <Search className="lens-market-search-icon" />
          <Input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search scaffolds"
            className="lens-market-search-input"
          />
        </div>
      </div>

      <div className="lens-market-results">
        <CatalogSection title="Builtins">
          <AsyncListBoundary
            loading={loading}
            isEmpty={filteredScaffolds.length === 0}
            loadingFallback={<SkeletonList rows={6} leading rowHeight={56} />}
            contentClassName="lens-market-row-grid"
          >
            {filteredScaffolds.map((scaffold) => {
              const schema = schemaById.get(scaffold.id);
              const surface = surfaceById.get(scaffold.id);
              const Icon = surface?.Icon ?? Wrench;
              const enabled = activeScaffolds.has(scaffold.id);
              return (
                <CatalogRow
                  key={scaffold.id}
                  title={schema?.label ?? scaffold.label}
                  description={
                    schema?.description || scaffold.description || scaffold.id
                  }
                  enabled={enabled}
                  enabledLabel="Attached"
                  icon={<Icon className="lens-market-header-icon-glyph" />}
                  saving={savingId === scaffold.id}
                  onOpen={() => onOpenScaffold(scaffold.id)}
                  onToggle={() =>
                    enabled
                      ? onRemoveScaffold(scaffold.id)
                      : onAddScaffold(scaffold.id)
                  }
                />
              );
            })}
          </AsyncListBoundary>
        </CatalogSection>
      </div>
    </>
  );
}
