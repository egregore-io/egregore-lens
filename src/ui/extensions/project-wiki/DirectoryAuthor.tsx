import type { CSSProperties } from "react";
import { collectionTones } from "./directoryModel";

// Directory uses a mirrored five-cell mark and the six collection tones.
const tones = Object.values(collectionTones);
export function DirectoryAuthor({ name }: { name: string }) {
  if (name === "Author unlisted") return <span className="nd-muted">{name}</span>;
  const seed = Array.from(name).reduce((a, c) => Math.imul(a, 31) + c.charCodeAt(0) | 0, 11) >>> 0;
  const cells = Array.from({ length: 15 }, (_, bit) => {
    const x = bit % 3, y = Math.floor(bit / 3);
    return seed & (1 << bit) ? `M${x} ${y}h1v1h-1zM${4-x} ${y}h1v1h-1z` : "";
  }).join("");
  return <span className="nd-person" style={{ "--who": tones[seed % tones.length] } as CSSProperties}>
    <svg aria-hidden="true" viewBox="0 0 5 5" fill="currentColor"><path d={cells} /></svg>
    {name}
  </span>;
}
