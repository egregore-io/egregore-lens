import { Check, Copy, type LucideProps } from "lucide-react";
import { Swaps } from "./Swaps";
import "./copyWords.css";

/** The sign of a copy button: its tick is drawn. */
export const CopySign = ({ copied, ...look }: { copied: boolean } & Pick<LucideProps, "className" | "size">) => (
  <Swaps name={copied ? "copied" : "copy"} way="drawn">{copied ? <Check aria-hidden {...look} /> : <Copy aria-hidden {...look} />}</Swaps>
);

/** Copy, and Copied. The word rolls, and the button is as wide for one as for the other. */
export const CopyWord = ({ copied, before = "Copy", after = "Copied" }: { copied: boolean; before?: string; after?: string }) => (
  <span className="lens-copy-word">
    <i data-word={before} aria-hidden />
    <i data-word={after} aria-hidden />
    <Swaps name={copied ? after : before} way="flies">{copied ? after : before}</Swaps>
  </span>
);
