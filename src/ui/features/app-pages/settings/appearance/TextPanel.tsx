import type { ChatDetail, DensityMode } from "@/lib/appearance";
import { useChatVersionsOffered } from "@/ui/features/chat/versions/chatVersion";
import { NumberField, SettingLine } from "@/ui/design/patterns/settingRows";
import { FontPicker } from "./FontPicker";
import type { Look } from "./look";
import { RadioSet, Switch } from "./RadioSet";

const DETAIL = [{ value: "sleek", label: "Short" }, { value: "detailed", label: "Every step" }] as const;
const SPACING = [{ value: "comfortable", label: "Wide" }, { value: "compact", label: "Tight" }] as const;

export function TextPanel({ look }: { look: Look }) {
  const { appearance, updateAppearance, loader } = look, detailed = useChatVersionsOffered();
  return <>
    <h3>Text</h3>
    <SettingLine label="Font" rowId="ui-font">
      <FontPicker kind="text" label="Font" value={appearance.uiFont} loader={loader} onChange={(uiFont) => updateAppearance({ uiFont })} />
    </SettingLine>
    <SettingLine label="Size" rowId="font-size">
      <NumberField label="Size of the text" value={appearance.uiFontSize} min={14} max={24} onChange={(uiFontSize) => updateAppearance({ uiFontSize })} />
    </SettingLine>
    <SettingLine label="Width of a line" rowId="chat-width">
      <NumberField label="Width of a line" value={appearance.chatWidth} min={40} max={72} step={2} onChange={(chatWidth) => updateAppearance({ chatWidth })} />
    </SettingLine>
    <h3>Code</h3>
    <SettingLine label="Font" rowId="code-font">
      <FontPicker kind="code" label="Font for code" value={appearance.codeFont} loader={loader} onChange={(codeFont) => updateAppearance({ codeFont })} />
    </SettingLine>
    <SettingLine label="Size" rowId="code-font-size">
      <NumberField label="Size of code" value={appearance.codeFontSize} min={6} max={96} onChange={(codeFontSize) => updateAppearance({ codeFontSize })} />
    </SettingLine>
    <h3>Chat</h3>
    {detailed ? (
      <div className="lens-look-ask" data-settings-row="chat-detail">
        <p>How much of an agent’s work a chat shows</p>
        <RadioSet<ChatDetail, (typeof DETAIL)[number]> label="How much of an agent’s work a chat shows" items={DETAIL} value={appearance.chatDetail} testid="appearance-chat-detail"
          onChange={(chatDetail) => updateAppearance({ chatDetail })} />
      </div>
    ) : null}
    <SettingLine label="Show where messages from agents came in" rowId="chat-senders" hint="Shows the sender’s face at the edge of the chat. Messages stay in the inbox when this is off.">
      <Switch label="Show where messages from agents came in" value={appearance.chatSenders} testid="appearance-chat-senders" onChange={(chatSenders) => updateAppearance({ chatSenders })} />
    </SettingLine>
    <div className="lens-look-ask" data-settings-row="density">
      <p>Spacing</p>
      <RadioSet<DensityMode, (typeof SPACING)[number]> label="Spacing" items={SPACING} value={appearance.density} testid="appearance-density" onChange={(density) => updateAppearance({ density })} />
    </div>
  </>;
}
