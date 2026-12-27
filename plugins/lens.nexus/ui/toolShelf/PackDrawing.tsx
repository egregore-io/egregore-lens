// A line drawing for every pack, always the same one for the same name. Nothing is fetched for it.
import { useMemo } from "react";
import { numberOf } from "./packShelf";

function linesOf(name: string, width: number, height: number, lines: number) {
  const seed = numberOf(name);
  const part = (k: number) => ((seed * (k * 37 + 11)) % 997) / 997;
  const corners = 3 + Math.floor(part(1) * 4);
  const [twist, start, small] = [0.5 + part(2) * 2.2, part(3) * 6.3, 0.2 + 0.35 * part(4)];
  return Array.from({ length: lines }, (_, line) => {
    const along = line / (lines - 1);
    const size = (1 - along * (1 - small)) * Math.min(width, height) * 0.4;
    const x = width / 2 + (along - 0.5) * width * 0.64 * (part(5) - 0.5);
    const y = height / 2 + (along - 0.5) * height * 0.6 * (part(6) - 0.5);
    const points = Array.from({ length: corners }, (_, corner) => {
      const angle = start + along * twist + (corner * 2 * Math.PI) / corners;
      return `${(x + Math.cos(angle) * size).toFixed(1)} ${(y + Math.sin(angle) * size).toFixed(1)}`;
    });
    return { d: `M${points.join("L")}Z`, opacity: (0.18 + 0.75 * along).toFixed(2) };
  });
}

function Drawing({ name, width, height, lines, className }: { name: string; width: number; height: number; lines: number; className: string }) {
  const drawn = useMemo(() => linesOf(name, width, height, lines), [name, width, height, lines]);
  return <svg className={className} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">{drawn.map(({ d, opacity }, line) => <path key={line} d={d} opacity={opacity} />)}</svg>;
}

export const PackSign = ({ name, large }: { name: string; large?: boolean }) => (
  <span className="nx-pack-sign" data-large={large || undefined} aria-hidden="true"><Drawing name={name} width={42} height={42} lines={6} className="nx-pack-lines" /></span>
);
export const PackArt = ({ name }: { name: string }) => <Drawing name={name} width={290} height={190} lines={34} className="lens-page-drawing nx-pack-lines nx-pack-art" />;
