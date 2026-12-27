import { ChevronDown, ChevronRight, Pencil, SquareTerminal } from "lucide-react";
import type { AppearanceSettings } from "@/lib/appearance";
import { RowButton, StateWord, TextField } from "@/ui/design/patterns/settingRows";

/** Small pieces of Lens in the look that is chosen, so that a change can be seen beside it. */
export function PlainPreview({ show, appearance }: { show: "components" | "chat" | "code"; appearance: AppearanceSettings }) {
  if (show === "components") return (
    <div className="lens-look-parts">
      <div><RowButton kind="key">Send</RowButton><RowButton>Attach</RowButton><RowButton kind="quiet">Cancel</RowButton></div>
      <div><TextField readOnly tabIndex={-1} placeholder="Filter" aria-label="A field" /><RowButton>Newest<ChevronDown aria-hidden="true" /></RowButton></div>
      <div><StateWord tone="good">Running</StateWord><StateWord tone="warn">Waiting</StateWord><StateWord tone="bad">Failed</StateWord></div>
    </div>
  );
  if (show === "chat") return (
    <div className="lens-look-chat"><div style={{ maxWidth: `${appearance.chatWidth}rem` }}>
      <p data-mine="">Is the front page ready?</p>
      {appearance.chatDetail === "sleek" ? <p data-work=""><ChevronRight aria-hidden="true" />Changed 2 files, ran 1 command</p> : <>
        <p data-work=""><Pencil aria-hidden="true" />Changed the front page and its style</p>
        <p data-work=""><SquareTerminal aria-hidden="true" />Checked every link: 24 of 24 work</p>
      </>}
      <p data-answer="">Yes. <span>The new picture</span> is in, and the page opens in under a second.</p>
    </div></div>
  );
  return (
    <div className="lens-look-code" style={{ fontFamily: appearance.codeFont, fontSize: `${appearance.codeFontSize}px` }}>
      <i>1</i><span><b>const</b> page = {"{"}</span>
      <i>2</i><span>  title: <em>"Front page"</em>,</span>
      <i>3</i><span>  ready: <b>true</b>,</span>
      <i>4</i><span>{"};"}</span>
    </div>
  );
}
