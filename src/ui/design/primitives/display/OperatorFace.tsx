import type { CSSProperties } from "react";
import { Identicon } from "./Identicon";
import "./operatorFace.css";

export type OperatorAvatar =
  | Readonly<{ kind: "identicon"; seed: string; palette?: string }>
  | Readonly<{ kind: "image"; mime: "image/png" | "image/jpeg" | "image/webp"; data: string }>;

const SAFE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);
const SAFE_BASE64 = /^[A-Za-z0-9+/=\r\n]+$/;

export function operatorAvatarImageSrc(avatar: OperatorAvatar | null | undefined): string | null {
  if (!avatar || avatar.kind !== "image") return null;
  if (!SAFE_IMAGE_MIMES.has(avatar.mime)) return null;
  const cleaned = avatar.data.trim();
  if (!cleaned || !SAFE_BASE64.test(cleaned)) return null;
  return `data:${avatar.mime};base64,${cleaned}`;
}

export function operatorFaceSeed(
  avatar: OperatorAvatar | null | undefined,
  identityId: string | null | undefined,
  fallbackName: string | null | undefined,
): string {
  if (avatar?.kind === "identicon" && avatar.seed.trim()) {
    return avatar.seed.trim();
  }
  const id = identityId?.trim();
  if (id) return id;
  const name = fallbackName?.trim();
  return name || "You";
}

export function OperatorFace({
  avatar,
  identityId,
  name,
  size = 24,
  className,
}: {
  avatar?: OperatorAvatar | null;
  identityId?: string | null;
  name?: string | null;
  size?: number;
  className?: string;
}) {
  const src = operatorAvatarImageSrc(avatar);
  const seed = operatorFaceSeed(avatar, identityId, name);
  const style = { "--face-size": `${size}px` } as CSSProperties;
  return (
    <span
      className={className ? `lens-operator-face ${className}` : "lens-operator-face"}
      style={style}
      aria-hidden="true"
    >
      {src ? (
        <img className="lens-operator-face-img" src={src} alt="" />
      ) : (
        <Identicon seed={seed} className="lens-operator-face-svg" />
      )}
    </span>
  );
}
