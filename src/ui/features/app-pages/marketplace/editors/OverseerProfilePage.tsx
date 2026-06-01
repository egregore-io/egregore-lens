import {
  useCallback,
  useEffect,
  useState,
} from "react";
import {
  ChevronRight,
  Eye,
  Loader2,
  Trash2,
} from "lucide-react";
import {
  Button,
  Textarea,
} from "@/ui/design/primitives";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type {
  ActiveProfileResult,
  OverseerProfileBundle,
  OverseerTemplateVariable,
  ProfileManagerPort,
} from "@/ports";
import {
  buildOverseerBehaviorMarkdown,
  formatInstructionStats,
} from "../../MarketplaceScaffoldViews";
import {
  AuxModelSurfaceRow,
  AuxNumberRow,
  AuxPreviewBubble,
  AuxSectionPill,
  AuxSelectRow,
  AuxTextareaRow,
  AuxTextRow,
  AuxVariable,
} from "./AuxiliaryRows";
import {
  DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
  DEFAULT_OVERSEER_PROFILE_ID,
  DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
  OVERSEER_CONCURRENCY_OPTIONS,
  OVERSEER_CONTEXT_MODE_OPTIONS,
  OVERSEER_MODE_OPTIONS,
  REASONING_EFFORT_OPTIONS,
} from "../model/constants";
import {
  currentOverseerProfileFromActive,
  getActiveOverseerProfileId,
} from "../model/profileHelpers";
import {
  defaultOverseerTemplateVariables,
  expandOverseerTemplateVariables,
  formatAuxVariableValue,
  renderOverseerTemplatePreview,
} from "../overseerTemplates";

export function OverseerProfilePage({
  activeProfile,
  bundle,
  forceEditable,
  isSaving,
  profileManager,
  onBack,
  onDelete,
  onLoad,
  onSaveCurrent,
  onSaveProfile,
}: {
  activeProfile: ActiveProfileResult | null;
  bundle: OverseerProfileBundle;
  forceEditable?: boolean;
  isSaving: boolean;
  profileManager: ProfileManagerPort;
  onBack: () => void;
  onDelete: () => void;
  onLoad: () => void;
  onSaveCurrent: (bundle: OverseerProfileBundle) => void;
  onSaveProfile: (bundle: OverseerProfileBundle) => void;
}) {
  const loadedProfileId = getActiveOverseerProfileId(activeProfile);
  const isLoaded = loadedProfileId === bundle.id || Boolean(forceEditable);
  const [draft, setDraft] = useState(bundle);
  const [page, setPage] = useState<"details" | "instructions">("details");
  const [rawOpen, setRawOpen] = useState(false);
  const [templateVariables, setTemplateVariables] = useState<
    OverseerTemplateVariable[]
  >(defaultOverseerTemplateVariables());
  const [systemMessageDraft, setSystemMessageDraft] = useState(
    bundle.system_message ?? "",
  );
  const canDelete =
    Boolean(bundle.id) &&
    !isLoaded &&
    !bundle.builtin &&
    bundle.id !== DEFAULT_OVERSEER_PROFILE_ID;

  useEffect(() => {
    const next = isLoaded
      ? currentOverseerProfileFromActive(activeProfile, bundle)
      : bundle;
    setDraft(next);
    setSystemMessageDraft(next.system_message ?? "");
    setPage("details");
    setRawOpen(false);
  }, [activeProfile, bundle, isLoaded]);

  useEffect(() => {
    let cancelled = false;
    profileManager.getOverseerTemplateVariables()
      .then((result) => {
        if (!cancelled && result.variables.length > 0) {
          setTemplateVariables(result.variables);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTemplateVariables(defaultOverseerTemplateVariables());
        }
      });
    return () => {
      cancelled = true;
    };
  }, [profileManager]);

  const updateDraft = (patch: Partial<OverseerProfileBundle>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const systemMessage = draft.system_message ?? "";
  const wakeIngressTemplate =
    draft.wake_ingress_template ?? DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE;
  const firstWakeIngressTemplate =
    draft.first_wake_ingress_template ??
    draft.wake_ingress_template ??
    DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE;
  const recurringWakeIngressTemplate =
    draft.recurring_wake_ingress_template ??
    draft.wake_ingress_template ??
    DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE;
  const introspectionRequestTemplate =
    draft.introspection_request_template ??
    DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE;
  const generatedBehaviorMarkdown = buildOverseerBehaviorMarkdown({
    ...draft,
    wake_ingress_template: wakeIngressTemplate,
    first_wake_ingress_template: firstWakeIngressTemplate,
    recurring_wake_ingress_template: recurringWakeIngressTemplate,
    introspection_request_template: introspectionRequestTemplate,
  });
  const previewWakeIngress = renderOverseerTemplatePreview(firstWakeIngressTemplate);
  const variableRows = expandOverseerTemplateVariables(templateVariables);
  const systemMessageStats = formatInstructionStats(systemMessage);
  const systemMessagePreview =
    systemMessage.trim().replace(/\s+/g, " ").slice(0, 180) ||
    "No instructions saved yet.";
  const promptPath = draft.prompt_path?.trim() || null;
  const openPromptInEditor = useCallback(() => {
    if (!promptPath) return;
    requestPaneActivation("file_manager", { reveal: true });
    window.dispatchEvent(
      new CustomEvent("lens:open-file", {
        detail: { path: promptPath },
      }),
    );
  }, [promptPath]);
  const saveInstructions = useCallback(() => {
    const nextDraft = {
      ...draft,
      system_message: systemMessageDraft,
    };
    setDraft(nextDraft);
    if (isLoaded) onSaveCurrent(nextDraft);
    else onSaveProfile(nextDraft);
  }, [
    draft,
    isLoaded,
    onSaveCurrent,
    onSaveProfile,
    systemMessageDraft,
  ]);

  if (page === "instructions") {
    return (
      <div className="mx-auto flex w-full max-w-[760px] flex-col pb-24">
        <Button
          type="button"
          onClick={() => setPage("details")}
          variant="ghost"
          size="sm"
          className="mb-8 w-fit justify-start px-0 text-muted-foreground hover:text-foreground"
        >
          <span>Profiles</span>
          <ChevronRight className="size-3.5" />
          <span>Overseer</span>
          <ChevronRight className="size-3.5" />
          <span>{bundle.name}</span>
          <ChevronRight className="size-3.5" />
          <span className="text-foreground">Instructions</span>
        </Button>

        <header className="mb-8 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold">Overseer instructions</h1>
            <p className="mt-2 max-w-[42rem] text-sm leading-6 text-muted-foreground">
              Edit the system message copy used by this Overseer profile.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!promptPath}
              title={
                promptPath
                  ? "Open the managed prompt copy in the editor"
                  : "Save the profile once to materialize an editable prompt file"
              }
              onClick={openPromptInEditor}
            >
              Open in editor
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isSaving}
              onClick={saveInstructions}
            >
              {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {isLoaded ? "Save current" : "Save profile"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setPage("details")}
            >
              Back
            </Button>
          </div>
        </header>

        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="flex items-center justify-between gap-4 border-b px-4 py-3 text-sm">
            <span className="text-muted-foreground">System message</span>
            <span className="text-muted-foreground">
              {formatInstructionStats(systemMessageDraft)}
            </span>
          </div>
          <Textarea
            value={systemMessageDraft}
            onChange={(event) => setSystemMessageDraft(event.target.value)}
            spellCheck={false}
            disabled={isSaving}
            style={{ minHeight: "min(560px, calc(100vh - 320px))" }}
            className="w-full resize-none bg-background px-4 py-4 font-mono text-sm leading-6 outline-none disabled:opacity-60"
          />
          <div className="flex items-center justify-between gap-4 border-t px-4 py-3">
            <span className="text-sm text-muted-foreground">
              Changes return to the profile draft.
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={() => {
                  setSystemMessageDraft(draft.system_message ?? "");
                  setPage("details");
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={isSaving}
                onClick={() => {
                  updateDraft({ system_message: systemMessageDraft });
                  setPage("details");
                }}
              >
                Apply to draft
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={isSaving}
                onClick={saveInstructions}
              >
                {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
                {isLoaded ? "Save current" : "Save profile"}
              </Button>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1180px] flex-col pb-24">
      <div className="mx-auto w-full max-w-[860px]">
        <Button
          type="button"
          onClick={onBack}
          variant="ghost"
          size="sm"
          className="mb-8 w-fit justify-start px-0 text-muted-foreground hover:text-foreground"
        >
          <span>Profiles</span>
          <ChevronRight className="size-3.5" />
          <span>Overseer</span>
          <ChevronRight className="size-3.5" />
          <span className="text-foreground">{bundle.name}</span>
        </Button>

        <header className="mb-8 flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground">
              <Eye className="size-6" />
            </div>
            <div className="min-w-0">
              <h1 className="text-2xl font-semibold">{bundle.name}</h1>
              <p className="mt-2 max-w-[42rem] text-sm leading-6 text-muted-foreground">
                {isLoaded
                  ? "Current profile Overseer config. Edits here do not mutate the saved profile."
                  : "Editing a saved Overseer JSON profile. It is only used when an agent profile chooses this profile."}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {canDelete ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={onDelete}
                title="Delete this Overseer profile"
              >
                <Trash2 className="size-3.5" />
                Delete
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              disabled={isSaving}
              onClick={() => (isLoaded ? onSaveCurrent(draft) : onSaveProfile(draft))}
            >
              {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {isLoaded ? "Save current" : "Save profile"}
            </Button>
            {!isLoaded ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={onLoad}
                disabled={isSaving}
              >
                Use for current profile
              </Button>
            ) : null}
          </div>
        </header>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="flex min-w-0 flex-col gap-4">
          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Metadata</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Structured fields serialized into the generated auxiliary profile.
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="rounded-full border border-emerald-500/30 px-2 py-0.5 text-xs text-emerald-300">
                  current
                </span>
                <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                  generates md
                </span>
              </div>
            </div>
            <div className="divide-y">
              <AuxTextRow
                label="Profile name"
                value={draft.name}
                disabled={isSaving}
                onChange={(name) => updateDraft({ name })}
              />
              <AuxModelSurfaceRow
                label="Model surface"
                hint="Defaults to the current profile model unless explicitly overridden."
                value={draft.provider ?? ""}
                disabled={isSaving}
                profileManager={profileManager}
                onChange={(provider) => updateDraft({ provider: provider || null })}
              />
              <AuxSelectRow
                label="Thinking budget"
                value={draft.reasoning_effort || "auto"}
                disabled={isSaving}
                options={REASONING_EFFORT_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(reasoning_effort) => updateDraft({ reasoning_effort })}
              />
              <AuxSelectRow
                label="Context mode"
                hint="Summary sends a compact review prompt; events sends recent event context."
                value={draft.context_mode || "summary"}
                disabled={isSaving}
                options={OVERSEER_CONTEXT_MODE_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(context_mode) => updateDraft({ context_mode })}
              />
              <AuxSelectRow
                label="Overseer mode"
                hint="Wake is the classic evaluator lifecycle; persistent keeps an auxiliary branch/runtime active."
                value={draft.overseer_mode || "wake"}
                disabled={isSaving}
                options={OVERSEER_MODE_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(overseer_mode) => updateDraft({ overseer_mode })}
              />
              <AuxSelectRow
                label="Concurrency"
                hint="Concurrent lets the worker continue while the Overseer runs; sequential waits for the Overseer before the worker continues."
                value={draft.concurrency || "concurrent"}
                disabled={isSaving}
                options={OVERSEER_CONCURRENCY_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(concurrency) => updateDraft({ concurrency })}
              />
              <AuxNumberRow
                label="First wake"
                hint="Early evaluator pass after the worker has moved enough to inspect."
                value={draft.first_wake ?? draft.overseer_awake}
                disabled={isSaving}
                onChange={(first_wake) =>
                  updateDraft({
                    first_wake: first_wake ?? 2,
                    overseer_awake: first_wake ?? 2,
                  })
                }
              />
              <AuxNumberRow
                label="Cadence"
                hint="Recurring evaluator cadence after the first wake in the same run."
                value={draft.cadence ?? draft.overseer_cadence}
                disabled={isSaving}
                onChange={(cadence) =>
                  updateDraft({
                    cadence: cadence ?? 5,
                    overseer_cadence: cadence ?? 5,
                  })
                }
              />
              <AuxNumberRow
                label="Max tool failures"
                hint="Wake when total failed tool results in this run reach this count. Blank disables it."
                value={draft.max_tool_failures ?? null}
                placeholder="disabled"
                disabled={isSaving}
                onChange={(max_tool_failures) =>
                  updateDraft({
                    max_tool_failures: max_tool_failures ?? null,
                  })
                }
              />
              <AuxNumberRow
                label="Consecutive tool failures"
                hint="Wake when this many consecutive tool batches contain failures. Blank disables it."
                value={draft.consecutive_tool_failures ?? null}
                placeholder="disabled"
                disabled={isSaving}
                onChange={(consecutive_tool_failures) =>
                  updateDraft({
                    consecutive_tool_failures:
                      consecutive_tool_failures ?? null,
                  })
                }
              />
              <AuxNumberRow
                label="Token threshold"
                hint="Wake again when total session tokens advance by this many. Blank disables token-threshold wakes."
                value={draft.overseer_token_threshold ?? null}
                placeholder="disabled"
                disabled={isSaving}
                onChange={(overseer_token_threshold) =>
                  updateDraft({
                    overseer_token_threshold: overseer_token_threshold ?? null,
                  })
                }
              />
              <AuxTextRow
                label="Private scaffold profile"
                hint="Reserved for the Overseer's private scaffolds."
                value={draft.private_scaffold_profile_id ?? ""}
                placeholder="default"
                disabled={isSaving}
                onChange={(private_scaffold_profile_id) =>
                  updateDraft({
                    private_scaffold_profile_id:
                      private_scaffold_profile_id || null,
                  })
                }
              />
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">System instructions</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Not edited in this auxiliary profile.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={() => {
                  setSystemMessageDraft(draft.system_message ?? "");
                  setPage("instructions");
                }}
              >
                Edit
              </Button>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-4">
              <div className="min-w-0 text-sm leading-6 text-muted-foreground">
                The Overseer system prompt is a separate editable surface. This
                profile only defines metadata, wake ingress, and introspection
                behavior.
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                  <span>{systemMessageStats}</span>
                  <span className="truncate">
                    {promptPath ? "Prompt copy available" : "Save once to create an editor file"}
                  </span>
                  <span className="truncate">{systemMessagePreview}</span>
                </div>
              </div>
              <span className="shrink-0 rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                external
              </span>
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Behavior profile</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Wake ingress and introspection behavior generate the raw markdown profile.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setRawOpen(true)}
              >
                View raw md
              </Button>
            </div>
            <div className="divide-y">
              <AuxTextareaRow
                label="Automatic first wake"
                hint="Used for the first automatic Overseer wake in a worker run. Insert variables with {{variable_name}}."
                value={firstWakeIngressTemplate}
                disabled={isSaving}
                minRows={13}
                onChange={(first_wake_ingress_template) =>
                  updateDraft({
                    first_wake_ingress_template,
                    wake_ingress_template: first_wake_ingress_template,
                  })
                }
              />
              <AuxTextareaRow
                label="Successive wake"
                hint="Used after the first automatic wake. This lets follow-up checks be shorter or more pointed."
                value={recurringWakeIngressTemplate}
                disabled={isSaving}
                minRows={13}
                onChange={(recurring_wake_ingress_template) =>
                  updateDraft({ recurring_wake_ingress_template })
                }
              />
              <AuxTextareaRow
                label="Introspection request"
                hint="Includes tool-failure guidance. Worker-facing internal thoughts are agent-controlled tool calls, not user-edited profile fields."
                value={introspectionRequestTemplate}
                disabled={isSaving}
                minRows={16}
                onChange={(introspection_request_template) =>
                  updateDraft({ introspection_request_template })
                }
              />
            </div>
          </section>
        </section>

        <aside className="flex min-w-0 flex-col gap-4">
          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Sections</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                UI sections that generate the markdown file.
              </p>
            </div>
            <div className="space-y-1 p-2">
              <AuxSectionPill label="Metadata" suffix="ui" active />
              <AuxSectionPill label="System instructions" suffix="external" />
              <AuxSectionPill label="Behavior profile" suffix="md" />
              <AuxSectionPill label="Automatic first wake" suffix="child" />
              <AuxSectionPill label="Successive wake" suffix="child" />
              <AuxSectionPill label="Introspection request" suffix="child" />
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Parsed preview</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Generated from the builder state.
              </p>
            </div>
            <div className="space-y-3 p-3">
              <AuxPreviewBubble label="Worker context copy" tone="worker">
                User: build the vector image editor now.
              </AuxPreviewBubble>
              <AuxPreviewBubble label="Worker context copy" tone="worker">
                Assistant: I will scaffold the project and run a build check.
              </AuxPreviewBubble>
              <AuxPreviewBubble label="Wake Context" tone="ingress">
                <pre className="whitespace-pre-wrap font-mono text-xs leading-5">
                  {previewWakeIngress}
                </pre>
              </AuxPreviewBubble>
              <AuxPreviewBubble label="Overseer thought" tone="thought">
                <pre className="whitespace-pre-wrap font-mono text-xs leading-5">
{`I should run the build before opening more files.`}
                </pre>
              </AuxPreviewBubble>
              <div className="overflow-hidden rounded-lg border border-sky-500/40 bg-sky-950/20 text-xs">
                <div className="flex items-center justify-between border-b border-sky-500/30 px-3 py-2 font-mono text-sky-200">
                  <span>tool request internal_thoughts</span>
                  <span>call_01</span>
                </div>
                <pre className="whitespace-pre-wrap px-3 py-3 font-mono leading-5 text-foreground">
{`{"content":"<internal_thoughts>Run the build check before reopening completed files.</internal_thoughts>"}`}
                </pre>
              </div>
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Variables</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Use dotted paths such as {"{{session_params.agent.token_budget}}"} inside
                wake and introspection templates. Values are read-only and resolved from
                agent.state at wake time.
              </p>
            </div>
            <div className="space-y-3 p-4 text-sm">
              {variableRows.map((variable) => (
                <AuxVariable
                  key={variable.key}
                  name={`{{${variable.key}}}`}
                  description={variable.description || formatAuxVariableValue(variable.value)}
                  value={variable.value}
                />
              ))}
            </div>
          </section>
        </aside>
      </div>

      {rawOpen ? (
        <div
          className="lens-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-8 py-10"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRawOpen(false);
          }}
        >
          <section className="lens-modal-panel flex max-h-full w-full max-w-[900px] flex-col overflow-hidden border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Generated raw markdown</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Inspection output from the builder. This is not the default editing surface.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setRawOpen(false)}
              >
                Close
              </Button>
            </div>
            <Textarea
              value={generatedBehaviorMarkdown}
              readOnly
              spellCheck={false}
              className="min-h-[560px] flex-1 resize-none bg-background px-4 py-4 font-mono text-sm leading-6 outline-none"
            />
          </section>
        </div>
      ) : null}
    </div>
  );
}
