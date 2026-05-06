// Fallback body for scaffold types we don't have a custom renderer for.
// Wrapped externally by PanelShell.

interface Props {
  type: string;
  summary: string;
  state: Record<string, unknown>;
}

export function DefaultPanel({ state }: Props) {
  return <pre className="default-state">{JSON.stringify(state, null, 2)}</pre>;
}
