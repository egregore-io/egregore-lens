import type { FormName } from "./forms";
import type { Moves } from "./hang";
import { Sculpture } from "./Sculpture";

/** The sculptures of the six covers, in their order, each at the moment it is known by. */
const FORMS: readonly [form: FormName, at: number][] = [["nautilus", 15], ["jellyfish", 19], ["manta", 22], ["wave", 26], ["urchin", 30], ["scallop", 34]];

/** The sculpture of a project, alone in the water of the window. */
export function Cover({ of, moves = "always", className }: { of: number; moves?: Moves; className?: string }) {
  const [form, at] = FORMS[of % FORMS.length] ?? FORMS[0]!;
  return <Sculpture form={form} at={at} zoom={1.08} moves={moves} className={className} />;
}
