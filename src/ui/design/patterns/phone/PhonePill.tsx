import { forwardRef, type ButtonHTMLAttributes, type ReactNode, type Ref } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

type Press = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "title" | "children">;

/** The name of what one looks at, over the content. With `onClick` or `opens` it is a key. */
export const PhonePill = forwardRef<HTMLButtonElement | HTMLSpanElement, Press & {
  title: ReactNode;
  /** A second, quiet line: the model of an agent. */
  line?: ReactNode;
  mark?: ReactNode;
  /** What it opens is tied to it from outside, as by the trigger of a menu. */
  opens?: boolean;
}>(function PhonePill({ title, line, mark, opens, className, ...press }, ref) {
  const words = <>
    {mark && <span className="lens-phone-pill-mark" aria-hidden="true">{mark}</span>}
    <span className="lens-phone-pill-words"><strong>{title}</strong>{line && <small>{line}</small>}</span>
  </>;
  const look = cn("lens-phone-pill lens-phone-part", className);
  return press.onClick || opens
    ? <button type="button" {...press} ref={ref as Ref<HTMLButtonElement>} className={look}>{words}<ChevronDown aria-hidden="true" /></button>
    : <span ref={ref} className={look}>{words}</span>;
});
