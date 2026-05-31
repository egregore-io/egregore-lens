import {
  ChevronDown,
  Search,
  Wrench,
} from "lucide-react";
import {
  Button,
  Input,
} from "@/ui/design/primitives";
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
      <h1 className="mb-7 text-center text-2xl font-medium">Scaffolds</h1>

      <div className="mb-7 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search scaffolds"
            className="h-9 pl-9"
          />
        </div>
        <Button variant="secondary" className="h-9 gap-1.5">
          Built in
          <ChevronDown className="size-3.5" />
        </Button>
        <Button variant="secondary" className="h-9 gap-1.5">
          All
          <ChevronDown className="size-3.5" />
        </Button>
      </div>

      <CatalogSection title="Builtins">
        {loading ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading scaffolds...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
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
                  icon={<Icon className="size-6" />}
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
          </div>
        )}
      </CatalogSection>
    </>
  );
}
