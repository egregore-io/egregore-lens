import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePlace } from "./phonePlaces";
import { useSurfaceFrameKey } from "./surfaceHeader";

/** Signs of one part of a page (its search, its choices), beside those the page's title brings. */
export function PhonePageSigns({ children }: { children: ReactNode }) {
  const key = useSurfaceFrameKey();
  const place = usePhonePlace(usePhoneLayout() && key ? `signs:${key}` : null);
  return place && createPortal(<span className="lens-phone-part-signs">{children}</span>, place);
}
