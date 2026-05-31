import type { HTMLAttributes } from "react";
import { cn } from "@/lib/utils";

export type TextTone = "default" | "muted" | "faint";

export type TextProps = HTMLAttributes<HTMLParagraphElement> & {
  tone?: TextTone;
};

export function Text({ className, tone = "default", ...props }: TextProps) {
  return (
    <p
      className={cn("lens-text", className)}
      data-tone={tone}
      {...props}
    />
  );
}
