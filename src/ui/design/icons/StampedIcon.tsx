import { useId, type SVGProps } from "react";
import "./stampedIcon.css";

/**
 * Lens's own icons: stamped from the metal of the Lens mark, on its angles,
 * with flat ends and one cut. `solid` is filled, `cut` is taken out of it and
 * `bars` are drawn as strokes of the same metal.
 */
const SHAPES = {
  /** The Lens mark itself. */
  lens: { solid: "M5.73 15.28L6.13 15.28L6.13 8.61L11.61 5.45L8.39 3.59L2.91 6.75L2.91 17.25L5.73 18.88ZM17.87 8.61L17.87 14.94L21.09 13.08L21.09 6.75L12 1.5L9.17 3.13L12.29 4.93L12.09 5.27ZM21.09 17.25L21.09 13.99L17.97 15.79L17.78 15.45L12 18.78L6.52 15.62L6.52 19.34L12 22.5Z" },
  new: { bars: "M12 3.5v6.3M12 14.2v6.3M3.5 12h6.3M14.2 12h6.3" },
  workspace: {
    solid: "M12 2.7l9 5-9 5-9-5z",
    bars: "M3.5 12.2l8.5 4.7 8.5-4.7M3.5 16.5l8.5 4.7 8.5-4.7",
  },
  projects: { solid: "M3.5 5h7l2.2 3h7.8v12h-17z", cut: "M3 11.5h12" },
  /** The Nexus mark itself, in its drawing for small sizes. */
  nexus: { solid: "M12 1.5L7.72 3.97L10.7 5.69L10.7 8.1L10.56 11.17L7.97 12.82L5.88 14.03L2.91 12.31L2.91 17.25L7.18 19.72L7.18 16.28L9.27 15.07L12 13.66L14.73 15.07L16.82 16.28L16.82 19.72L21.09 17.25L21.09 12.31L18.12 14.03L16.03 12.82L13.44 11.17L13.3 8.1L13.3 5.69L16.28 3.97ZM2.91 10.93L5.25 12.28L5.25 8.1L8.87 6.01L6.53 4.66L2.91 6.75ZM12 22.5L15.62 20.41L15.62 17.71L12 19.8L8.38 17.71L8.38 20.41ZM21.09 6.75L17.47 4.66L15.13 6.01L18.75 8.1L18.75 12.28L21.09 10.93Z" },
  board: { solid: "M5 5h14v16H5z", cut: "M8.5 11.5h7M8.5 15.5h4.5M8 7.3h8" },
  plugins: {
    solid: "M3.5 4H11v7.5H3.5zM3.5 13.5H11V21H3.5zM13 13.5h7.5V21H13zM16.7 2l5.2 5.2-5.2 5.2-5.2-5.2z",
  },
  settings: {
    solid: "M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9zM12 9l-2.6 1.5v3L12 15l2.6-1.5v-3z",
  },
  chat: { solid: "M3.5 4h17v13.5h-6L10 22v-4.5H3.5z", cut: "M8 10.7h8" },
  files: { solid: "M5.5 3H13v5.5h5.5V21h-13zM14.5 3l4 4h-4z", cut: "M9 13h6M9 16.7h4" },
} satisfies Record<string, { solid?: string; cut?: string; bars?: string }>;

export type StampedIconName = keyof typeof SHAPES;

export function StampedIcon({ name, className = "", ...rest }: { name: StampedIconName } & SVGProps<SVGSVGElement>) {
  const id = useId();
  const { solid, cut, bars }: { solid?: string; cut?: string; bars?: string } = SHAPES[name];
  const metal = `url(#${id}metal)`;
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" {...rest} className={`lens-stamped ${className}`.trim()}>
      <linearGradient id={`${id}metal`} gradientUnits="userSpaceOnUse" x1="5" y1="2" x2="17" y2="23">
        <stop className="lens-stamped-high" />
        <stop className="lens-stamped-mid" offset=".5" />
        <stop className="lens-stamped-low" offset="1" />
      </linearGradient>
      {cut && (
        <mask id={`${id}cut`} maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
          <path d="M0 0h24v24H0z" fill="#fff" />
          <path d={cut} stroke="#000" strokeWidth="1.7" />
        </mask>
      )}
      {solid && <path d={solid} fill={metal} fillRule="evenodd" mask={cut ? `url(#${id}cut)` : undefined} />}
      {bars && <path d={bars} stroke={metal} strokeWidth="2.7" />}
    </svg>
  );
}
