// T-198: the Needs-you sign-in mark (KeyRound, warning tone), reused by every
// roster surface that shows "Sign-in required" so they all read the same.
import { KeyRound } from "lucide-react";

export function SignInRequiredMark({ size = 12 }: { size?: number }) {
  return (
    <KeyRound
      className="nx-sign-in-mark"
      size={size}
      strokeWidth={1.6}
      aria-hidden="true"
    />
  );
}
