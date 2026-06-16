export type LensSuggestionPillProps = React.ButtonHTMLAttributes<HTMLButtonElement>;

export function LensSuggestionPill(props: LensSuggestionPillProps) {
  return <button {...props} type={props.type ?? "button"} />;
}
