import { forwardRef } from "react";
import { Button, type ButtonProps } from "./Button";
import { cn } from "@/lib/utils";

export const IconButton = forwardRef<HTMLButtonElement, ButtonProps>(
  function IconButton({ className, ...props }, ref) {
    return (
      <Button
        ref={ref}
        className={cn("lens-icon-button", className)}
        {...props}
      />
    );
  },
);
