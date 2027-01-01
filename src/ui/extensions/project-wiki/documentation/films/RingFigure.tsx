const RINGS = 12;

/** Rings of a figure with so many sides, each turned a little further. It takes the colour of the text around it. */
export function RingFigure({ sides }: { sides: number }) {
  return <svg viewBox="-50 -50 100 100" aria-hidden="true">{Array.from({ length: RINGS }, (_, ring) => {
    const last = ring === RINGS - 1, reach = 40 * (.25 + .068 * ring);
    const points = Array.from({ length: sides }, (__, side) => {
      const angle = side * Math.PI * 2 / sides - Math.PI / 2 + (sides === 4 ? Math.PI / 4 : 0) + (RINGS - 1 - ring) * .05;
      return `${(Math.cos(angle) * reach).toFixed(1)} ${(Math.sin(angle) * reach).toFixed(1)}`;
    });
    return <path key={ring} d={`M${points.join("L")}Z`} fill="none" stroke="currentColor" strokeWidth={last ? 1.6 : .9} strokeOpacity={last ? 1 : .18 + .35 * Math.abs(Math.sin(ring * .8))} />;
  })}</svg>;
}
