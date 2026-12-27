import { useState, type ReactNode } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import "./browserSignIn.css";

/**
 * A sign-in that goes on in the person's own browser: what to do there, the code to
 * type if there is one, and the two ways to its page. Nothing opens by itself: the
 * person decides in which browser or profile. For any program: whoever shows it opens
 * the page (`openSignInPage`), ends the sign-in on Cancel and takes it away when it is
 * done. `link` is the address the sign-in began with: a later one from the browser's
 * address bar does not work elsewhere. It is only copied, never drawn or logged.
 */
export function BrowserSignIn({ link, code, opened, disabled, onOpen, children }: {
  /** Null where the page cannot be opened from, such as another computer. */
  link?: string | null;
  code?: string | null;
  /** False when no browser came, null before this window was asked to open the page. */
  opened: boolean | null;
  disabled?: boolean;
  onOpen(): void;
  /** Further ways on, as buttons of the same row. */
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState<{ what: "code" | "link"; done: boolean } | null>(null);
  const copy = (what: "code" | "link", text: string) => {
    // Without a clipboard the call itself throws. What it says goes nowhere: it could name the address.
    void Promise.resolve().then(() => navigator.clipboard.writeText(text))
      .then(() => setCopied({ what, done: true }), () => setCopied({ what, done: false }));
  };
  const has = (what: "code" | "link") => copied?.what === what && copied.done;
  const mark = (what: "code" | "link") => has(what) ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />;
  const lead = !link || (opened && !has("link")) ? "Finish signing in in your browser."
    : has("link") ? "Paste the link into the browser or profile you want."
    : opened === null ? "Open the sign-in page in your browser, or copy the link for another browser or profile."
    : null;
  return (
    <div className="lens-browser-sign-in" data-testid="browser-sign-in">
      {lead
        ? <p className="lens-browser-sign-in-lead" role="status">{lead}{code ? " Enter this code there:" : ""}</p>
        : <p className="lens-browser-sign-in-lead" role="alert">Lens could not open your browser. Copy the link and paste it into a browser yourself.</p>}
      {code ? (
        <div className="lens-browser-sign-in-code">
          <code>{code}</code>
          <button type="button" onClick={() => copy("code", code)}>{mark("code")}{has("code") ? "Copied" : "Copy code"}</button>
        </div>
      ) : null}
      <div className="lens-browser-sign-in-ways">
        {link ? <>
          <Button variant="primary" disabled={disabled} onClick={() => { setCopied(null); onOpen(); }}>
            <ExternalLink size={14} aria-hidden="true" />Open in browser
          </Button>
          <Button variant="outline" onClick={() => copy("link", link)}>
            {has("link") ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{has("link") ? "Copied" : "Copy link"}
          </Button>
        </> : null}
        {children}
      </div>
      {copied && !copied.done ? <p className="lens-browser-sign-in-note" role="alert">Lens could not copy the {copied.what}. Try again.</p> : null}
      <p className="lens-browser-sign-in-note">Lens carries on by itself when you are done there. It never sees your password.</p>
    </div>
  );
}
