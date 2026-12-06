import type { ButtonHTMLAttributes } from "react";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { UserRound, type LucideIcon } from "lucide-react";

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

function humanInitials(author: string): string | null {
  const trimmed = author.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "you" || lower === "user") return null;
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = Array.from(parts[0]!)[0] ?? "";
    const last = Array.from(parts[parts.length - 1]!)[0] ?? "";
    const pair = (first + last).toUpperCase();
    return pair || null;
  }
  return Array.from(parts[0]!)[0]?.toUpperCase() || null;
}

export function ReviewAvatar({
  author,
  authorType,
}: {
  author: string;
  authorType?: "user" | "agent";
}) {
  if (authorType === "user") {
    const initials = humanInitials(author);
    return (
      <span
        className="review-avatar review-avatar-human"
        data-avatar="human"
        aria-hidden="true"
        title={author}
      >
        {initials ?? <UserRound size={11} strokeWidth={2} aria-hidden="true" />}
      </span>
    );
  }
  return (
    <span className="review-avatar" aria-hidden="true" title={author}>
      <Identicon seed={author} />
    </span>
  );
}
