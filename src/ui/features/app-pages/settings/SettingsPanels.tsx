import { useSettings } from "@/stores/workbench/appChrome";
import { NumberRow, TextInputRow, ToggleRow } from "./controls";

export function ExperimentalPage() {
  const { experimental, updateExperimental } = useSettings();

  return (
    <div>
      <header className="lens-settings-page-header">
        <h1 className="lens-settings-page-title">Experimental</h1>
      </header>

      <section className="lens-settings-section">
        <div className="lens-settings-divide">
          <TextInputRow
            label="External editor command"
            hint="Optional. Leave blank to use the OS default opener; use {path} if the command needs a placeholder."
            value={experimental.externalEditorCommand}
            placeholder="xdg-open {path}"
            onChange={(externalEditorCommand) =>
              updateExperimental({ externalEditorCommand })
            }
          />
        </div>
      </section>
    </div>
  );
}

export function ContextExplorerSettingsPage() {
  const { experimental, updateExperimental } = useSettings();

  return (
    <div>
      <header className="lens-settings-page-header">
        <h1 className="lens-settings-page-title">Context Explorer</h1>
        <p className="lens-settings-page-subtitle">
          Compare the PACT context tree with the last actual provider request.
        </p>
      </header>

      <section className="lens-settings-section">
        <div className="lens-settings-divide">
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
        </div>
      </section>
    </div>
  );
}
