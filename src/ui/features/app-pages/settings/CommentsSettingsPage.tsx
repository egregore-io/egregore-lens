import { Button } from "@/ui/design/primitives";
import {
  renderReplyLine,
  validateReplyInstruction,
} from "@/threads/commentMessage";
import {
  isStandardReplyInstruction,
  resetReplyInstruction,
  useReplyInstruction,
  writeReplyInstruction,
} from "@/threads/replyInstructionSettings";
import { SettingRow, SettingsGroup } from "./controls";
import "./nativePanels.css";

const SAMPLE_ADDRESS = "TH-8:001";

export function CommentsSettingsPage() {
  const config = useReplyInstruction();
  const standard = isStandardReplyInstruction(config);
  const check = validateReplyInstruction(config);
  const preview = renderReplyLine(SAMPLE_ADDRESS, config, true);

  return (
    <div className="lens-native-panels">
      <SettingsGroup title="Comment replies">
        <SettingRow
          label="Reply command or tool"
          hint="The command or tool inserted for {command} when a comment is sent to an agent. Applies from the next comment on."
        >
          <input
            type="text"
            aria-label="Reply command or tool"
            className="lens-input"
            value={config.command}
            onChange={(event) =>
              writeReplyInstruction({ ...config, command: event.target.value })
            }
          />
        </SettingRow>
        <SettingRow
          label="Reply instruction line"
          hint="The line sent with each comment telling agents how to answer. Use {command} and {address}."
          wide
        >
          <textarea
            aria-label="Reply instruction line"
            className="lens-input"
            rows={3}
            value={config.line}
            onChange={(event) =>
              writeReplyInstruction({ ...config, line: event.target.value })
            }
          />
        </SettingRow>
        {check.warning ? (
          <div role="alert" className="lens-settings-warning">
            {check.warning} The standard line is used until this is fixed.
          </div>
        ) : null}
        <SettingRow
          label="Next comment preview"
          hint="Exactly what will be appended to the next comment sent to an agent."
          wide
        >
          <code data-testid="reply-instruction-preview">{preview}</code>
        </SettingRow>
        <SettingRow
          label="Restore standard"
          hint="Put the reply command and instruction line back to Lens's standard text."
        >
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={standard}
            onClick={() => resetReplyInstruction()}
          >
            Reset to standard
          </Button>
        </SettingRow>
      </SettingsGroup>
    </div>
  );
}
