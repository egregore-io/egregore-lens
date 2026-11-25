import { useSettings } from "@/stores/workbench/appChrome";
import { PREVIEW_BUILD } from "@/ui/features/editor/vimSettings";
import { NumberRow, SettingsGroup, TextInputRow, ToggleRow } from "./controls";

export function ExperimentalPage() {
  const { experimental, updateExperimental } = useSettings();

  return (
    <div>
      <SettingsGroup title="External tools">
        <TextInputRow
          label="External editor command"
          hint="Optional. Leave blank to use the OS default opener; use {path} if the command needs a placeholder."
          value={experimental.externalEditorCommand}
          placeholder="xdg-open {path}"
          onChange={(externalEditorCommand) =>
            updateExperimental({ externalEditorCommand })
          }
        />
      </SettingsGroup>
      <SettingsGroup title="Editor">
        <ToggleRow
          label="Vim keys in the editor"
          hint='Modal Vim keybindings in the editor. The system clipboard registers ("+ and "*) are not available.'
          checked={experimental.editorVim}
          testid="editor-vim-switch"
          onChange={(editorVim) => updateExperimental({ editorVim })}
        />
      </SettingsGroup>
      {PREVIEW_BUILD ? (
        <SettingsGroup title="Editor preview">
          <ToggleRow
            label="Editor preview features"
            hint="Try editor features that are still in preview. Dev and prealpha builds only."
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
  const { experimental, updateExperimental } = useSettings();

  return (
    <div>
      <SettingsGroup title="Inspector">
        <ToggleRow
          label="Show context comparison"
          hint="Controls the side-panel inspector. The provider request is still redacted before it reaches the UI."
          checked={experimental.contextExplorerEnabled}
          onChange={(contextExplorerEnabled) =>
            updateExperimental({ contextExplorerEnabled })
          }
        />
        <NumberRow
          label="Preview character limit"
          hint="Maximum JSON characters shown per side before truncation."
          value={experimental.contextExplorerMaxChars}
          onChange={(value) =>
            updateExperimental({
              contextExplorerMaxChars: value ?? 24_000,
            })
          }
        />
        <ToggleRow
          label="Show request metadata"
          hint="Provider, capture time, message count, and tool count."
          checked={experimental.contextExplorerShowMetadata}
          onChange={(contextExplorerShowMetadata) =>
            updateExperimental({ contextExplorerShowMetadata })
          }
        />
      </SettingsGroup>
    </div>
  );
}
