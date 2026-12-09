import { Globe, Monitor, Smartphone } from "lucide-react";
import type { DeviceKind } from "../devicesApi";

/** Icon for an owner device: phone, browser or desktop. */
export function DeviceIcon({
  kind,
  size = 16,
}: {
  kind: DeviceKind | null | undefined;
  size?: number;
}) {
  if (kind === "phone") return <Smartphone size={size} aria-hidden="true" />;
  if (kind === "browser") return <Globe size={size} aria-hidden="true" />;
  return <Monitor size={size} aria-hidden="true" />;
}
