import { DEFAULT_APPEARANCE, readAppearance } from "./projectAppearance";
import { designNames } from "./projectDesign";

export type ProjectColorSwatch = Readonly<{
  hex: string;
  label: string;
}>;

export const PROJECT_COLOR_SWATCHES: readonly ProjectColorSwatch[] = [
  { hex: "#8fb0d6", label: "Slate blue" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#a892d8", label: "Muted violet" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#c78fb4", label: "Dusty rose" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#cf8f7f", label: "Terracotta" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#cf9a6a", label: "Warm ochre" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#c2a561", label: "Soft gold" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#74b48c", label: "Sage green" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#6fb3ae", label: "Sea teal" }, // lens-style-allow: user-selectable project colour preset
  { hex: "#b9c0c6", label: "Cool silver" }, // lens-style-allow: user-selectable project colour preset
];

export const DEFAULT_PROJECT_COLOR = PROJECT_COLOR_SWATCHES[0].hex;

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function isValidHexColor(value: string | null | undefined): value is string {
  return typeof value === "string" && HEX_COLOR_RE.test(value.trim());
}

export function normalizeHexColor(value: string | null | undefined): string {
  if (isValidHexColor(value)) return value.trim().toLowerCase();
  return DEFAULT_PROJECT_COLOR;
}

export function hexToHsv(hex: string): readonly [number, number, number] {
  const clean = normalizeHexColor(hex).slice(1);
  const num = Number.parseInt(clean, 16);
  const r = ((num >> 16) & 255) / 255;
  const g = ((num >> 8) & 255) / 255;
  const b = (num & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let hue = 0;
  if (delta > 0) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
  }
  return [(hue * 60 + 360) % 360, max > 0 ? delta / max : 0, max];
}

export function hsvToHex(hue: number, saturation: number, value: number): string {
  const h = ((hue % 360) + 360) % 360;
  const s = Math.max(0, Math.min(1, saturation));
  const v = Math.max(0, Math.min(1, value));
  const channel = (n: number) => {
    const k = (n + h / 60) % 6;
    const raw = v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
    return Math.round(raw * 255).toString(16).padStart(2, "0");
  };
  return `#${channel(5)}${channel(3)}${channel(1)}`;
}

export function projectThemeSummary(metadata: Record<string, unknown> | null | undefined): string {
  if (!metadata || !metadata.appearance) return "Same as Lens";
  const parsed = readAppearance(metadata.appearance);
  const sameAsDefault = JSON.stringify(parsed) === JSON.stringify(DEFAULT_APPEARANCE);
  if (sameAsDefault) return "Same as Lens";
  const design = parsed.defaults?.design ?? parsed.control.design;
  if (design && design in designNames) return designNames[design];
  return "Custom";
}
