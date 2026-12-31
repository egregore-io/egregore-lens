import { CopyWord } from "@/ui/design/motion/CopyWords";
import { useEffect, useRef, useState } from "react";

/**
 * A secret that is shown once: to read, to select and to copy. It lives only
 * in the panel that shows it and is gone with it.
 */
export function OneTimeCode({ label, value, copy }: { label: string; value: string; copy: string }) {
  const [said, setSaid] = useState("");
  const timer = useRef<number>();
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const press = async () => {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setSaid("Copied");
      timer.current = window.setTimeout(() => setSaid(""), 2_000);
    } catch {
      field.current?.select();
      setSaid("It could not be copied. It is selected now: press Ctrl C.");
    }
  };
  return (
    <div className="nx-md-once">
      <textarea ref={field} className="nx-md-once-code" readOnly rows={3} spellCheck={false} aria-label={label} value={value}
        onFocus={(event) => event.currentTarget.select()} />
      <button type="button" className="nx-md-btn" data-tone="key" onClick={() => void press()}><CopyWord copied={said === "Copied"} before={copy} /></button>
      <span className="nx-md-sheet-sub" role="status">{said === "Copied" ? "" : said}</span>
    </div>
  );
}
