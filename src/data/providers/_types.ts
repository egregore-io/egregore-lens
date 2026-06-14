// Shared types for provider logo modules. Each module under
// `src/data/providers/` default-exports a component matching `LogoMark`,
// keyed by filename (e.g. `claude-code.tsx` ↔ provider `claude-code`).

export interface LogoProps {
  size?: number;
  className?: string;
}

export type LogoMark = React.FC<LogoProps>;
