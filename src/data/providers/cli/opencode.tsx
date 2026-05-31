import type { LogoMark } from "../_types";

// Official OpenCode dark-square mark — frame in F1ECEC with a darker
// inner square. Brand colors are part of the mark, so currentColor isn't
// honored here.
const Mark: LogoMark = ({ size = 14, className }) => {
  const maskId = `opencode-mask-${size}`;
  const clipId = `opencode-clip-${size}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="30 0 240 300"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <g clipPath={`url(#${clipId})`}>
        <mask
          id={maskId}
          style={{ maskType: "luminance" } as React.CSSProperties}
          maskUnits="userSpaceOnUse"
          x="30"
          y="0"
          width="240"
          height="300"
        >
          <path d="M270 0H30V300H270V0Z" fill="white" />
        </mask>
        <g mask={`url(#${maskId})`}>
          <path d="M210 240H90V120H210V240Z" fill="#4B4646" />
          <path d="M210 60H90V240H210V60ZM270 300H30V0H270V300Z" fill="#F1ECEC" />
        </g>
      </g>
      <defs>
        <clipPath id={clipId}>
          <rect x="30" width="240" height="300" fill="white" />
        </clipPath>
      </defs>
    </svg>
  );
};

export default Mark;
