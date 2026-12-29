import { Choice } from "./Choice";
export type NerveHalf = "records" | "knowledge";
/** The two halves of the Nerve Center: what the project wrote down, and the guides. */
export function NerveHalves({ value, onChange }: { value: NerveHalf; onChange(value: NerveHalf): void }) {
  return <Choice label="What to see" value={value} onChange={onChange} options={[["records", "Reports and Records"], ["knowledge", "Knowledge Base"]]} />;
}
