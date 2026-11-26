import type { ButtonHTMLAttributes } from "react";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import type { LucideIcon } from "lucide-react";

interface ControlProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  icon: LucideIcon;
}

export function ReviewButton({
  label,
  icon: Icon,
  title = label,
  ...props
}: ControlProps) {
  return (
    <button
      type="button"
      className="review-icon"
      aria-label={label}
      title={title}
      {...props}
    >
      <Icon size={15} aria-hidden="true" />
    </button>
  );
}

export function ReviewAvatar({ author }: { author: string }) {
  return (
    <span className="review-avatar" aria-hidden="true" title={author}>
      <Identicon seed={author} />
    </span>
  );
}
