import { createContext, useContext } from "react";

// Only the phone's right drawer supplies a close action. Keep the provider
// mounted so switching to a full page does not recreate the editor or guest.
export const PhoneDrawerContext = createContext<(() => void) | null>(null);
export function usePhoneDrawerClose() {
  return useContext(PhoneDrawerContext);
}
