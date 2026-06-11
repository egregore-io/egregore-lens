import { clsx, type ClassValue } from "clsx";

// Post-tailwind cn(): plain class composition. Merge semantics were only
// needed to resolve conflicting utility classes, which no longer exist.
export function cn(...inputs: ClassValue[]) {
  return clsx(inputs);
}
