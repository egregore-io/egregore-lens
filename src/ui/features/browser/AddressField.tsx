import { useId, useLayoutEffect, useRef, useState, type InputHTMLAttributes } from "react";
import { askedAddress } from "./askedAddress";
import { useSearchEngine } from "./searchEngine";

/** Where an address or words are typed. Nothing is asked of anybody before Enter. */
export function AddressField({ label, address = "", focused, className, onGo, onLeave, children, ...input }: {
  label: string;
  /** The address now, selected whole, ready to be changed or copied. */
  address?: string;
  focused: boolean;
  className: string;
  onGo: (url: string) => void;
  /** Escape, Enter without a change, or work that went on elsewhere. `byKey`: the keys need a place. */
  onLeave?: (byKey: boolean) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, "onChange" | "value">) {
  const engine = useSearchEngine();
  const field = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(address);
  const [problem, setProblem] = useState<string | null>(null);
  const problemId = useId();
  useLayoutEffect(() => {
    if (!focused) return;
    field.current?.focus({ preventScroll: true });
    field.current?.select();
  }, [focused]);
  return (
    <form className={className} onSubmit={(event) => {
      event.preventDefault();
      if (address && text.trim() === address) return onLeave?.(true);
      const asked = askedAddress(text, engine);
      if (asked?.kind === "refused") setProblem(asked.why);
      else if (asked) onGo(asked.url);
    }}>
      {children}
      <input
        {...input}
        ref={field}
        type="text"
        aria-label={label}
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? problemId : undefined}
        placeholder="Address or search"
        autoComplete="off"
        autoCapitalize="off"
        spellCheck={false}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setProblem(null);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          if (onLeave) {
            event.preventDefault();
            event.stopPropagation();
            onLeave(true);
            return;
          }
          if (text !== address || problem) {
            event.preventDefault();
            event.stopPropagation();
            setText(address);
            setProblem(null);
          }
        }}
        onBlur={() => {
          // Another window came in front: what was typed waits.
          if (document.hasFocus()) onLeave?.(false);
        }}
      />
      {problem ? <span id={problemId} role="alert" className="address-problem">{problem}</span> : null}
    </form>
  );
}
