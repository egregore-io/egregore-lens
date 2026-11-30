export type DurationInputUnit = "seconds" | "milliseconds";
export type DurationUnderMinute = "zero-minutes" | "seconds";

export interface FormatDurationOptions {
  inputUnit?: DurationInputUnit;
  subSecondLabel?: string;
  underMinute?: DurationUnderMinute;
}

export function formatDuration(
  value: number,
  {
    inputUnit = "seconds",
    subSecondLabel,
    underMinute = "zero-minutes",
  }: FormatDurationOptions = {},
): string {
  const normalized = Number.isFinite(value) ? Math.max(0, value) : 0;
  if (inputUnit === "milliseconds") {
    if (normalized < 1000 && subSecondLabel) return subSecondLabel;
    return formatSeconds(Math.round(normalized / 1000), underMinute);
  }
  return formatSeconds(Math.floor(normalized), underMinute);
}

function formatSeconds(
  totalSeconds: number,
  underMinute: DurationUnderMinute,
): string {
  if (underMinute === "seconds" && totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return `${hours}h ${minutes}m`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}
