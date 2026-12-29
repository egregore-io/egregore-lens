import { useCallback, useState, type ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { LaunchableHarness } from "../model";
import { HarnessMark, formatHarnessLabel } from "./HarnessMark";
import "./programInstall.css";

const maker: Record<LaunchableHarness, string> = {
  agy: "Google", claude: "Anthropic", codex: "OpenAI, ChatGPT",
  hermes: "Nous Research", opencode: "Any model",
};
export const programQuestion = "What do you like to use?";
const label = (kind: LaunchableHarness) => formatHarnessLabel(kind) ?? kind;

interface Props {
  programs: readonly LaunchableHarness[];
  installed?: readonly LaunchableHarness[];
  current?: LaunchableHarness;
  selected?: LaunchableHarness;
  presence?: Record<string, boolean | null>;
  disabled: boolean;
  onChoose(kind: LaunchableHarness): void;
  children?: ReactNode;
}

export function ProgramPicker({ programs, installed, current, selected, presence, disabled, onChoose, children }: Props) {
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const trigger = useCallback((el: HTMLButtonElement | null) => {
    if (el) setPane(el.closest<HTMLElement>(".nx-first-chat"));
  }, []);
  const marked = current ?? selected;
  const choices = [...new Set(programs)].sort((a, b) => label(a).localeCompare(label(b)));
  const state = (kind: LaunchableHarness) => presence
    ? presence[kind] == null ? "Checking…" : presence[kind] ? "Installed" : "Not installed"
    : installed && !installed.includes(kind) ? "Not installed" : null;
  return <DropdownMenu.Root modal={false}>
    <DropdownMenu.Trigger ref={trigger} type="button" disabled={disabled}
      className={current ? "nx-first-choice" : "nx-program-drop"}
      aria-label={current ? "Harness" : undefined} value={current}>
      {children ?? <>{selected ? label(selected) : "Choose one"} <ChevronDown size={16} aria-hidden /></>}
    </DropdownMenu.Trigger>
    <DropdownMenu.Content aria-label={programQuestion} className="nx-program-menu"
      data-inline={current ? true : undefined} collisionBoundary={pane ?? undefined}
      sideOffset={8} collisionPadding={12}>
      {choices.map(kind => <DropdownMenu.Item key={kind} asChild textValue={label(kind)}
        disabled={disabled} onSelect={() => onChoose(kind)}>
        <button type="button" className="nx-program-option" value={kind}
          aria-current={kind === marked ? true : undefined}>
          <HarnessMark harness={kind} decorative size={18} />
          <span>
            <b>{label(kind)}</b>
            <small>{maker[kind]}{state(kind) && <> · <span>{state(kind)}</span></>}</small>
          </span>
          {kind === marked && <Check size={16} aria-hidden />}
        </button>
      </DropdownMenu.Item>)}
    </DropdownMenu.Content>
  </DropdownMenu.Root>;
}
