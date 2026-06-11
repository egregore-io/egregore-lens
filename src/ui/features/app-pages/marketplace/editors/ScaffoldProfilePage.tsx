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
    <div className="lens-market-editor-page" style={{ maxWidth: 860 }}>
      <Button
        type="button"
        onClick={onOpenCatalog}
        variant="ghost"
        size="sm"
        className="lens-market-back-btn"
      >
        <span>Profiles</span>
        <ChevronRight className="lens-market-back-chevron" />
        <span style={{ color: "var(--lens-text-primary)" }}>{bundle.name || "default"}</span>
      </Button>

      <header className="lens-market-page-header">
        <div className="lens-market-page-header-lead">
          <h1 className="lens-market-page-header-title">{profileName || "Scaffold profile"}</h1>
          <p className="lens-market-page-header-desc">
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
              <Loader2 className="lens-market-header-action-icon" style={{ animation: "lens-spinner-rotate 1s linear infinite" }} />
            ) : (
              <Trash2 className="lens-market-header-action-icon" />
            )}
            Delete
          </Button>
        ) : null}
      </header>

      <section className="lens-market-profile-card">
        <div className="lens-market-profile-card-header">
          <div className="u-min-w-0">
            <h2 className="lens-market-card-title">Profile details</h2>
            <p className="lens-market-card-subtitle">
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
              <Loader2 className="lens-market-header-spinner" />
            ) : null}
            Save profile
          </Button>
        </div>
        <div className="lens-market-profile-card-body">
          <Input
            value={profileName}
            disabled={savingId === bundle.id || bundle.builtin}
            onChange={(event) => setProfileName(event.target.value)}
            placeholder="Scaffold profile name"
            className="lens-market-profile-input"
          />
        </div>
      </section>

      <section className="lens-market-profile-card">
        <div className="lens-market-profile-card-header">
          <div className="u-min-w-0">
            <h2 className="lens-market-card-title">Instruction profile</h2>
            <p className="lens-market-card-subtitle">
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
              <Loader2 className="lens-market-header-spinner" />
            ) : null}
            Save instructions
          </Button>
        </div>
        <div className="lens-market-profile-card-body">
          <Input
            value={instructionName}
            onChange={(event) => setInstructionName(event.target.value)}
            placeholder="Instruction profile name"
            className="lens-market-profile-input"
          />
          <Textarea
            value={instructionText}
            onChange={(event) => setInstructionText(event.target.value)}
            spellCheck={false}
            className="lens-market-profile-textarea"
          />
        </div>
      </section>

      <section className="lens-market-scaffold-section">
        <h2 className="lens-market-scaffold-section-title">Included scaffolds</h2>
        <div className="lens-market-included-container">
          {includedScaffolds.length === 0 ? (
            <div className="lens-market-loading-row">
              No scaffolds attached to this profile yet.
            </div>
          ) : (
            <div className="lens-market-included-grid">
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
                    icon={<Icon className="lens-market-header-icon-glyph" />}
                    onOpen={() => onOpenScaffold(scaffold.id)}
                  />
                );
              })}
            </div>
          )}
        </div>
      </section>

      <div className="lens-market-search-bar">
        <div className="lens-market-search-field">
          <Search className="lens-market-search-icon" />
          <Input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search builtins"
            className="lens-market-search-input"
          />
        </div>
        <Button variant="secondary" className="lens-market-filter-btn">
          Built in
          <ChevronDown className="lens-market-filter-icon" />
        </Button>
        <Button variant="secondary" className="lens-market-filter-btn">
          All
          <ChevronDown className="lens-market-filter-icon" />
        </Button>
      </div>

      <CatalogSection title="Available builtins">
        {loading ? (
          <div className="lens-market-loading-row">
            Loading builtins...
          </div>
        ) : (
          <div className="lens-market-row-grid">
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
                  icon={<Icon className="lens-market-header-icon-glyph" />}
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
