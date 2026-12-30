/** The three values that everything else can follow. The script that writes the token files reads this as well, so it imports nothing. */
export const WHOLE = { ground: "bg-primary", ink: "text-primary", accent: "accent" } as const;

const mix = (from: string, share: number, into: string) => `color-mix(in srgb, var(--lens-${from}) ${share}%, ${into === "transparent" ? into : `var(--lens-${into})`})`;
const shares = (from: string, into: string, all: Record<string, number>) => Object.entries(all).map(([name, much]) => [name, mix(from, much, into)] as const);
/** What Lens mixes from the ground, the ink and the accent until a theme says it itself. */
export const MIXED = {
  ground: shares("bg-primary", "text-primary", { "bg-secondary": 97, "bg-tertiary": 94, "bg-hover": 90, "surface-inset": 98, "surface-raised": 91, "surface-selected": 83,
    "surface-panel": 97, "surface-panel-alt": 94, "surface-control": 97, "surface-control-hover": 90, "surface-subtle": 97, "surface-muted": 90, "surface-hover-strong": 83 }),
  ink: [...shares("text-primary", "bg-primary", { "text-secondary": 90, "text-muted": 62 }),
    ...shares("text-primary", "transparent", { "text-faint": 45, "bg-active": 7, "border-subtle": 6, "border-default": 11, "border-strong": 20 })],
  accent: [...shares("accent", "transparent", { "border-focus": 60, "accent-faint": 14 }), ["accent-hover", mix("accent", 82, "text-primary")], ["text-on-accent", "var(--lens-bg-primary)"]],
} as const satisfies Record<keyof typeof WHOLE, readonly (readonly [string, string])[]>;
