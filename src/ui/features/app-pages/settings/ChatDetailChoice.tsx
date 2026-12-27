import { Check } from "lucide-react";
import type { ReactNode } from "react";
import type { ChatDetail } from "@/lib/appearance";
import "./chatDetailChoice.css";

const word = (width: number) => <i style={{ inlineSize: `${width}%` }} />;
const mark = (tint: string) => <i data-mark="" style={{ inlineSize: "16%", background: tint }} />;
const said = (first: number, tint: string, last: number) => <span>{word(first)}{mark(tint)}{word(last)}</span>;

const VERSIONS: readonly { value: ChatDetail; name: string; says: string; picture: ReactNode }[] = [
  {
    value: "sleek", name: "Sleek", says: "The conversation. The work is one line you can open.",
    picture: <><b style={{ inlineSize: "46%" }} /><em />{said(40, "var(--lens-md-code)", 26)}{word(94)}{word(52)}<b style={{ inlineSize: "34%" }} /><em />{said(0, "var(--lens-tool-nexus)", 54)}</>,
  },
  {
    value: "detailed", name: "Detailed", says: "Every tool call as it happens, and what came back.",
    picture: <><b style={{ inlineSize: "46%" }} />{word(58)}<em /><em />{said(40, "var(--lens-md-code)", 26)}{said(24, "var(--lens-good)", 12)}<span data-buttons=""><i /><i /><i /><i /></span><b style={{ inlineSize: "34%" }} /><em /></>,
  },
];

/** How much of an agent's work a chat shows. */
export function ChatDetailChoice({ value, onChange }: { value: ChatDetail; onChange(value: ChatDetail): void }) {
  return (
    <fieldset className="lens-chat-choice" data-settings-row="chat-detail">
      <legend>Chat</legend>
      <p>How much of an agent’s work a chat shows.</p>
      {VERSIONS.map((version) => (
        <label key={version.value}>
          <input type="radio" name="chat-detail" value={version.value} checked={value === version.value} onChange={() => onChange(version.value)} />
          <span className="lens-chat-choice-picture" aria-hidden>{version.picture}</span>
          <strong>{version.name}<Check aria-hidden /></strong>
          <small>{version.says}</small>
        </label>
      ))}
    </fieldset>
  );
}
