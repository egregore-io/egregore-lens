import "./choice.css";

/** A few words beside each other, one of them chosen. */
export function Choice<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: readonly (readonly [NoInfer<T>, string])[]; onChange(value: NoInfer<T>): void;
}) {
  return <div className="kb-choice" role="group" aria-label={label}>{options.map(([id, word]) => (
    <button key={id} type="button" aria-pressed={id === value} onClick={() => onChange(id)}>{word}</button>
  ))}</div>;
}
