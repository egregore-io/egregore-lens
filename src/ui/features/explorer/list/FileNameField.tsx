import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { FileRowActions } from "./fileListContext";
import { FileKindIcon } from "./FileKindIcon";

/** A file's name, typed where the file stands. Enter keeps it, Escape leaves it. */
export function FileNameField({ name, fresh, depth = 0, warning, actions }: {
  name: string;
  /** A new file: leaving the field makes nothing. */
  fresh: boolean;
  depth?: number;
  /** Asked for once the field opens: what the new name would leave behind. */
  warning?: () => Promise<string | null>;
  actions: Pick<FileRowActions, "commitName" | "cancelNaming">;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(name);
  const [problem, setProblem] = useState<string | null>(null);
  const pending = useRef(false);
  const over = useRef(false);
  const problemId = useId();
  const [notice, setNotice] = useState<string | null>(null);
  const read = useRef(false);
  const ask = useRef(warning);
  const answer = useRef<Promise<string | null>>(Promise.resolve(null));
  useEffect(() => {
    let live = true;
    answer.current = (ask.current?.() ?? Promise.resolve(null)).catch(() => null);
    void answer.current.then((text) => { if (live) setNotice(text); });
    return () => { live = false; };
  }, []);
  // The sentence was on screen when Enter was pressed.
  useEffect(() => { read.current = notice !== null; }, [notice]);

  useLayoutEffect(() => {
    // The same folder can stand in the list twice. One field has the cursor.
    if (document.activeElement?.closest("[data-list-field]")) return;
    const field = input.current;
    if (!field) return;
    field.focus({ preventScroll: true });
    const dot = name.lastIndexOf(".");
    field.setSelectionRange(0, dot > 0 ? dot : name.length);
    field.scrollIntoView?.({ block: "nearest" });
  }, [name]);

  const leave = () => {
    if (over.current) return;
    over.current = true;
    actions.cancelNaming();
  };
  const keep = async () => {
    if (pending.current || over.current) return;
    const next = value.trim();
    if (!fresh && next === name) return leave();
    pending.current = true;
    // Enter before the sentence could be read shows it instead; Enter again renames.
    if (!read.current && await answer.current) {
      pending.current = false;
      return;
    }
    const reason = await actions.commitName(next);
    pending.current = false;
    if (reason === null) {
      over.current = true;
      return;
    }
    setProblem(reason);
    input.current?.focus();
  };

  return (
    <div className="files-name" data-list-field="" style={{ "--depth": depth } as React.CSSProperties}>
      <div className="files-name-line">
        <FileKindIcon path={value} />
        <input
          ref={input}
          aria-label="Name of the file"
          aria-invalid={problem ? true : undefined}
          aria-describedby={problem || notice ? problemId : undefined}
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setProblem(null);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              void keep();
            } else if (event.key === "Escape") {
              event.preventDefault();
              leave();
            }
          }}
          onBlur={() => {
            if (pending.current || !document.hasFocus()) return;
            // Leaving the field is no answer to the sentence under it.
            if (fresh || problem || notice) leave();
            else void keep();
          }}
        />
      </div>
      {problem ? <p id={problemId} role="alert">{problem}</p>
        : notice ? <p id={problemId} role="status">{notice}</p> : null}
    </div>
  );
}
