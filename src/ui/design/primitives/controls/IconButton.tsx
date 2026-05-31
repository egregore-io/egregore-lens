import { Button, type ButtonProps } from "./Button";
import { cn } from "@/lib/utils";

export function IconButton({ className, ...props }: ButtonProps) {
  return <Button className={cn("lens-icon-button", className)} {...props} />;
}
