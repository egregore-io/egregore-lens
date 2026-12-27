import { markPlaced } from "./OpenCodeKeys";
import "./firstChat.css";

/** At the message box, while the last message has no answer: what went wrong, and the way on in
 * front of the ways back. The opening page and the chat it becomes show this very one. */
export function RefusalNotice({ text, disabled = false, onAddKey, onSignIn, onModel, onRetry, other, onOther, onDismiss, ...rest }: {
  text: string;
  disabled?: boolean;
  onAddKey?(): void;
  onSignIn?(): void;
  onModel?(): void;
  onRetry?(): void;
  other?: string;
  onOther?(): void;
  onDismiss?(): void;
  "data-testid"?: string;
}) {
  const ways: [label: string, act: (() => void) | undefined][] = [
    ["Add a key", onAddKey], ["Sign in", onSignIn], ["Switch model", onModel],
    // This line goes away while it tries; the box stays.
    ["Try again", onRetry && (() => onRetry())],
  ];
  const there = ways.filter(([, act]) => act);
  return <div className="nx-first-signin-actions nx-first-refused" {...rest} onPointerDown={event => {
    const button = event.target instanceof Element && event.target.closest("button");
    if (button) markPlaced(button);
  }}>
    <span role="alert">{text}</span>
    {there.map(([label, act], index) => <button key={label} type="button" disabled={disabled}
      className={index ? "nx-first-signin-other" : "nx-first-signin-primary"} onClick={event => {
        if (act === ways[3]![1]) event.currentTarget.closest(".nx-session-chat")?.querySelector("textarea")?.focus({ preventScroll: true });
        act!();
      }}>{label}</button>)}
    {onOther && <button type="button" className="nx-first-signin-other" onClick={onOther}>{other}</button>}
    {onDismiss && <button type="button" className="nx-first-signin-other" onClick={onDismiss}>Dismiss</button>}
  </div>;
}
