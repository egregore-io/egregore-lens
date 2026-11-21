// ID-1 — deterministic GitHub-style identicons (Threads & Agents route spec).
// The drawing primitive is kernel-owned and reached ONLY through the public
// `@lens/plugin` door (contract C36); this module keeps the plugin's
// historical exports and its `nx-identicon` class so every Nexus mark
// (transcript, members, brief hero, hovercard) renders exactly as before.
// Same agent name → same mark everywhere. Harness identity stays on the
// badge, never the avatar.
import {
  Identicon as KernelIdenticon,
  identiconMark,
  identiconSeed,
  type IdenticonMark,
} from "@lens/plugin";

export { identiconMark, identiconSeed };
export type { IdenticonMark };

/** The avatar mark. Sizes via the parent box; the SVG fills 80% like the wire. */
export function Identicon({ name, className }: { name: string; className?: string }) {
  return (
    <KernelIdenticon
      seed={name}
      className={className ? `nx-identicon ${className}` : "nx-identicon"}
    />
  );
}
