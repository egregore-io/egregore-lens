import { DEFAULT_EXPERIMENTAL_SETTINGS } from "@/stores/workbench/appChrome/experimentalSettings";
import { useSettings } from "@/stores/workbench/appChrome";
import { PREVIEW_BUILD } from "@/ui/features/editor/vimSettings";
import { useState } from "react";
import { Input } from "@/ui/design/primitives";
import "./nativePanels.css";
import { NumberField } from "@/ui/design/patterns/settingRows";
import { SettingRow, SettingsGroup, ToggleRow, useRowWords } from "./controls";

export function ExperimentalPage() {
  const { experimental, updateExperimental } = useSettings();
  const words = useRowWords("external-editor-command");

  return (
    <div className="lens-native-panels">
      <SettingsGroup title="External tools">
        <SettingRow stacked label="External editor command" hint="Leave blank for your system default. Use {path} for the filename.">
          <Input
            className="lens-settings-input-wide"
            aria-label="External editor command"
            value={experimental.externalEditorCommand}
            placeholder={words ? "Your computer’s choice" : "xdg-open {path}"}
            onChange={(event) => updateExperimental({ externalEditorCommand: event.target.value })}
          />
        </SettingRow>
      </SettingsGroup>
      <SettingsGroup title="Editor">
        <ToggleRow
          label="Vim keys in the editor"
          hint='Use modal editing. System clipboard registers are unavailable.'
          checked={experimental.editorVim}
          testid="editor-vim-switch"
          onChange={(editorVim) => updateExperimental({ editorVim })}
        />
      </SettingsGroup>
      {PREVIEW_BUILD ? (
        <SettingsGroup title="Editor preview" actions={<small>Prealpha</small>}>
          <ToggleRow
            label="Editor preview features"
            hint="Available in development and prealpha builds."
            checked={experimental.editorPreview}
            testid="editor-preview-switch"
            onChange={(editorPreview) => updateExperimental({ editorPreview })}
          />
        </SettingsGroup>
      ) : null}
    </div>
  );
}

export function ContextExplorerSettingsPage() {
  const [draft, setDraft] = useState<string | null>(null);
  const { experimental, updateExperimental } = useSettings();
  const words = useRowWords("preview-character-limit");

  return (
    <div className="lens-native-panels">
      <SettingsGroup title="Inspector">
        <ToggleRow
          label="Show context comparison"
          hint="Compare the context with the redacted provider request."
          checked={experimental.contextExplorerEnabled}
          onChange={(contextExplorerEnabled) =>
            updateExperimental({ contextExplorerEnabled })
          }
        />
        <SettingRow label="Preview character limit" hint="Characters per side · 2,000 to 100,000">
          {words ? <NumberField label={words.label!} value={experimental.contextExplorerMaxChars} min={2_000} max={100_000} step={1_000}
            onChange={(limit) => updateExperimental({ contextExplorerMaxChars: Math.trunc(limit) })} /> : <Input
            type="number"
            aria-label="Preview character limit"
            min={2000}
            max={100000}
            value={draft ?? experimental.contextExplorerMaxChars}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            onBlur={({ currentTarget }) => {
              if (draft === null) return;
              setDraft(null);
              if (currentTarget.validity.badInput) return;
              const limit = draft === ""
                ? DEFAULT_EXPERIMENTAL_SETTINGS.contextExplorerMaxChars
                : currentTarget.valueAsNumber;
              if (!Number.isFinite(limit)) return;
              updateExperimental({
                contextExplorerMaxChars: Math.max(2_000, Math.min(100_000, Math.trunc(limit))),
              });
            }}
          />}
        </SettingRow>
        <ToggleRow
          label="Show request metadata"
          hint="Provider, capture time, messages and tools."
          checked={experimental.contextExplorerShowMetadata}
          onChange={(contextExplorerShowMetadata) =>
            updateExperimental({ contextExplorerShowMetadata })
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Inspector preview" rowId="inspector-preview" actions={words ? undefined : <small>Sample</small>}>
        <div className="lens-inspector-sample">
          {experimental.contextExplorerShowMetadata && <small>{words ? "Sent at 10:42, 8 messages, 3 tools" : "OpenAI · 10:42 AM · 8 messages · 3 tools"}</small>}
          <div className="lens-inspector-pair">
            {experimental.contextExplorerEnabled && <InspectorSample context title={words ? "Yours" : "Context"} />}
            <InspectorSample title={words ? "What was sent" : "Provider request"} />
          </div>
        </div>
      </SettingsGroup>
    </div>
  );
}

function InspectorSample({ context = false, title }: { context?: boolean; title: string }) {
  return (
    <div>
      <h3>{title}</h3>
      <pre>
        {"{\n  "}<span>"role"</span>: <b>"user"</b>{",\n  "}
        <span>{context ? '"text"' : '"content"'}</span>: <b>"Review the design."</b>{"\n}"}
      </pre>
    </div>
  );
}
