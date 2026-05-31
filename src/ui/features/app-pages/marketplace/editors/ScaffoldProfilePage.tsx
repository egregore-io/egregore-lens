import {
  useEffect,
  useState,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  Search,
  Trash2,
  Wrench,
} from "lucide-react";
import {
  Button,
  Input,
  Textarea,
} from "@/ui/design/primitives";
import type { ScaffoldInfo } from "@/lib/types";
import type {
  ScaffoldProfileBundle,
  ScaffoldSchema,
} from "@/ports";
import type { listPaneContributions } from "@/ui/workbench/protocol";
import {
  CatalogRow,
} from "../../MarketplaceScaffoldViews";
import { CatalogSection } from "../CatalogWidgets";
import { DEFAULT_SCAFFOLD_PROFILE_ID } from "../model/constants";

export function ScaffoldProfilePage({
  bundle,
  filteredScaffolds,
  loading,
  onAddScaffold,
  onDelete,
  onOpenCatalog,
  onOpenScaffold,
  onQueryChange,
  onSaveProfile,
  query,
  savingId,
  schemaById,
  scaffolds,
  surfaceById,
}: {
  bundle: ScaffoldProfileBundle;
  filteredScaffolds: ScaffoldInfo[];
  loading: boolean;
  onAddScaffold: (scaffoldId: string) => void;
  onDelete: () => void;
  onOpenCatalog: () => void;
  onOpenScaffold: (scaffoldId: string) => void;
  onQueryChange: (query: string) => void;
  onSaveProfile: (bundle: ScaffoldProfileBundle) => void;
  query: string;
  savingId: string | null;
  schemaById: Map<string, ScaffoldSchema>;
  scaffolds: ScaffoldInfo[];
  surfaceById: Map<string, ReturnType<typeof listPaneContributions>[number]>;
}) {
  const included = new Set(bundle.scaffolds);
  const includedScaffolds = scaffolds.filter((scaffold) =>
    included.has(scaffold.id),
  );
  const availableScaffolds = filteredScaffolds.filter(
    (scaffold) => !included.has(scaffold.id),
  );
  const canDelete =
    Boolean(bundle.id) &&
    !bundle.builtin &&
    bundle.id !== DEFAULT_SCAFFOLD_PROFILE_ID;
  const [profileName, setProfileName] = useState(bundle.name || "default");
  const [instructionName, setInstructionName] = useState(
    bundle.instruction_profile_name || "Default scaffold instructions",
  );
  const [instructionText, setInstructionText] = useState(bundle.instructions || "");

  useEffect(() => {
    setProfileName(bundle.name || "default");
    setInstructionName(bundle.instruction_profile_name || "Default scaffold instructions");
    setInstructionText(bundle.instructions || "");
  }, [bundle.id, bundle.name, bundle.instruction_profile_name, bundle.instructions]);

  const saveProfilePatch = (patch: Partial<ScaffoldProfileBundle>) => {
    onSaveProfile({
      ...bundle,
      name: profileName.trim() || bundle.name || "Scaffold profile",
      instruction_profile_name: instructionName,
      instructions: instructionText,
      ...patch,
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col pb-24">
      <Button
        type="button"
        onClick={onOpenCatalog}
        variant="ghost"
        size="sm"
        className="mb-8 w-fit justify-start px-0 text-muted-foreground hover:text-foreground"
      >
        <span>Profiles</span>
        <ChevronRight className="size-3.5" />
        <span className="text-foreground">{bundle.name || "default"}</span>
      </Button>

      <header className="mb-8 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">{profileName || "Scaffold profile"}</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            Configure this scaffold profile. Agent profiles that reference it pick
            up these saved scaffold settings.
          </p>
        </div>
        {canDelete ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={savingId === bundle.id}
            onClick={onDelete}
            title="Delete this scaffold profile"
          >
            {savingId === bundle.id ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-3.5" />
            )}
            Delete
          </Button>
        ) : null}
      </header>

      <section className="mb-8 rounded-lg border bg-card">
        <div className="grid gap-3 border-b px-4 py-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <div className="min-w-0">
            <h2 className="text-sm font-medium">Profile details</h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              Rename this scaffold profile. Agent profiles keep referencing the same profile id.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={savingId === bundle.id}
            onClick={() => saveProfilePatch({ name: profileName })}
          >
            {savingId === bundle.id ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : null}
            Save profile
          </Button>
        </div>
        <div className="grid gap-3 p-4">
          <Input
            value={profileName}
            disabled={savingId === bundle.id || bundle.builtin}
            onChange={(event) => setProfileName(event.target.value)}
            placeholder="Scaffold profile name"
            className="h-9"
          />
        </div>
      </section>

      <section className="mb-8 rounded-lg border bg-card">
        <div className="grid gap-3 border-b px-4 py-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <div className="min-w-0">
            <h2 className="text-sm font-medium">Instruction profile</h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              Scaffold-specific tool-use guidance appended to the active agent
              instructions when this scaffold profile is loaded.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={savingId === bundle.id}
            onClick={() => saveProfilePatch({})}
          >
            {savingId === bundle.id ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : null}
            Save instructions
          </Button>
        </div>
        <div className="grid gap-3 p-4">
          <Input
            value={instructionName}
            onChange={(event) => setInstructionName(event.target.value)}
            placeholder="Instruction profile name"
            className="h-9"
          />
          <Textarea
            value={instructionText}
            onChange={(event) => setInstructionText(event.target.value)}
            spellCheck={false}
            className="min-h-44 resize-y rounded-lg border bg-secondary px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-ring"
          />
        </div>
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-sm font-medium">Included scaffolds</h2>
        <div className="rounded-lg border bg-card p-3">
          {includedScaffolds.length === 0 ? (
            <div className="px-2 py-5 text-sm text-muted-foreground">
              No scaffolds attached to this profile yet.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {includedScaffolds.map((scaffold) => {
                const schema = schemaById.get(scaffold.id);
                const surface = surfaceById.get(scaffold.id);
                const Icon = surface?.Icon ?? Wrench;
                return (
                  <CatalogRow
                    key={scaffold.id}
                    title={schema?.label ?? scaffold.label}
                    description={
                      schema?.description || scaffold.description || scaffold.id
                    }
                    enabled
                    enabledLabel="Attached"
                    icon={<Icon className="size-6" />}
                    onOpen={() => onOpenScaffold(scaffold.id)}
                  />
                );
              })}
            </div>
          )}
        </div>
      </section>

      <div className="mb-7 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search builtins"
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

      <CatalogSection title="Available builtins">
        {loading ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading builtins...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
            {availableScaffolds.map((scaffold) => {
              const schema = schemaById.get(scaffold.id);
              const surface = surfaceById.get(scaffold.id);
              const Icon = surface?.Icon ?? Wrench;
              return (
                <CatalogRow
                  key={scaffold.id}
                  title={schema?.label ?? scaffold.label}
                  description={
                    schema?.description || scaffold.description || scaffold.id
                  }
                  enabled={false}
                  icon={<Icon className="size-6" />}
                  saving={savingId === scaffold.id}
                  onToggle={() => onAddScaffold(scaffold.id)}
                />
              );
            })}
          </div>
        )}
      </CatalogSection>
    </div>
  );
}
