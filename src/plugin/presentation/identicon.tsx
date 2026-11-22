/**
 * Compatibility re-export (C36). The kernel identicon primitive lives in the
 * design layer (`src/ui/design/primitives/display/Identicon.tsx`); this path
 * keeps the public `@lens/plugin` door and existing importers on the same
 * function objects. Nothing is drawn here.
 */
export { Identicon, identiconMark, identiconSeed } from "@/ui/design/primitives/display/Identicon";
export type { IdenticonMark } from "@/ui/design/primitives/display/Identicon";
