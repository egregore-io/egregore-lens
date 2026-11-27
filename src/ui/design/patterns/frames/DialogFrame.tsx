import { ModalDialog, type ModalDialogProps } from "./ModalDialog";
import "./dialogFrame.css";

export type DialogFrameProps = ModalDialogProps & {
  placement?: "center" | "sheet";
};

/** The themed shell for overlay content; placement and feature-specific content share the same chrome. */
export function DialogFrame({
  placement = "center",
  ...props
}: DialogFrameProps) {
  return <ModalDialog {...props} placement={placement} />;
}
