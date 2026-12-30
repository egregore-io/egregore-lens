import { Picture } from "@/ui/theme-views/Picture";

// The Spotlight illustrations use a single crop for the large cover and the
// small section books. All strokes use the section's current theme colour.
const curves = Array.from({ length: 19 }, (_, index) => index);
const reportEnds = [78, 89, 97, 100, 98, 91, 81, 70, 61, 56, 56, 62, 72, 82, 93, 99, 100, 96, 87];
const reportLengths = [36, 31, 21, 10, 5, 7, 17, 28, 35, 34, 25, 14, 6, 5, 13, 24, 33, 35, 29];
const decisionRadii = [53, 52, 49, 44, 39, 35, 29, 25, 22, 22, 23, 25, 30, 35, 39, 45, 49, 52, 52];

export function SectionArt({ section }: { section: string }) {
  return <Picture kind="section" name={section} className="lens-nerve-art"><Curves section={section} /></Picture>;
}

function Curves({ section }: { section: string }) {
  return (
    <svg className="lens-nerve-art" viewBox="0 0 300 130" preserveAspectRatio="xMidYMid slice"
      fill="none" stroke="currentColor" strokeWidth={section === "rcas" ? 1.35 : 1.3} aria-hidden="true" focusable="false">
      {curves.map(i => {
        const delta = i * 4;
        switch (section) {
          case "plans":
            return <path key={i} d={`M-5 ${100 + delta}Q60 ${18 + delta} 146 ${64 + delta}T325 ${delta - 24}`} />;
          case "specs":
            return <rect key={i} x={95 - i * 1.8} y={18 - i * 1.8} width={94 + delta} height={94 + delta}
              rx="18" transform={`rotate(${delta} 142 65)`} />;
          case "briefs":
            return <ellipse key={i} cx={130 + delta} cy={60 + i * 2} rx={105 - i * 3} ry="39"
              transform={`rotate(${i * 5 - 45} 155 70)`} />;
          case "decisions":
            return <circle key={i} cx={80 + i * 8} cy="65" r={decisionRadii[i]} />;
          case "reports":
            return <path key={i} strokeWidth="5" strokeLinecap="round"
              d={`M${16 + i * 15} ${reportEnds[i]}v-${reportLengths[i]}`} />;
          case "rcas":
            return <path key={i} transform={`translate(0 ${delta})`} opacity={Number((1 - Math.abs(i - 9) * .58 / 9).toFixed(2))}
              d={`M-5 31Q36 22 54 31T93 31Q102 31 111 18T128 35L143 ${i - 20}L155 67L169 17Q177 36 190 31T230 31T310 31`} />;
          default:
            return <path key={i} d={`M${12 + i * 6} 150V${56 - i * 2}l70 -38 70 38V150`} />;
        }
      })}
      {section === "rcas" && <>
        <circle cx="143" cy="25" r="18" opacity=".55" />
        <circle cx="143" cy="25" r="5" stroke="none" fill="var(--lens-text-primary)" />
      </>}
    </svg>
  );
}
