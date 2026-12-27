import { formatHarnessLabel } from "@/ui/features/references/chips/HarnessIcon";
import type { AccountView } from "./nexusManagerApi";
import { canonicalUsageProvider } from "./usageRuntimeQuota";

function stripHarnessPrefix(rawLabel: string, harness: string): string {
  const trimmed = rawLabel.trim();
  if (!trimmed) return "";
  const canonical = canonicalUsageProvider(harness);
  const display = formatHarnessLabel(harness) ?? harness;
  const prefixes = Array.from(
    new Set(
      [harness, canonical, display, canonical === "antigravity" ? "agy" : ""]
        .map((p) => p.trim())
        .filter(Boolean),
    ),
  );
  for (const prefix of prefixes) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const paren = new RegExp(`^${escaped}\\s*\\(([^()]+)\\)$`, "i").exec(trimmed);
    if (paren?.[1]?.trim()) return paren[1].trim();
    const spaced = new RegExp(`^${escaped}\\s+(.+)$`, "i").exec(trimmed);
    if (spaced?.[1]?.trim()) return spaced[1].trim();
  }
  return trimmed;
}

export function accountMeterLabel(
  account: Pick<AccountView, "harness" | "label" | "expectedHandle">,
  duplicateBaseOnProvider = false,
): string {
  const handle = account.expectedHandle?.trim() ?? "";
  const raw = account.label.trim();
  const stripped = stripHarnessPrefix(raw, account.harness);
  const canonical = canonicalUsageProvider(account.harness);
  const isBareHarness =
    !stripped ||
    stripped.toLowerCase() === account.harness.trim().toLowerCase() ||
    stripped.toLowerCase() === canonical;

  const base =
    isBareHarness || stripped.toLowerCase() === "default"
      ? handle || stripped || raw || account.harness
      : stripped;

  if (
    duplicateBaseOnProvider &&
    handle &&
    !base.toLowerCase().includes(handle.toLowerCase())
  ) {
    return `${base} · ${handle}`;
  }
  return base;
}
