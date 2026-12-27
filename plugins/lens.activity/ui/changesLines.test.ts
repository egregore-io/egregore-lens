import { expect, it } from "vitest";
import { faceSizeOf, placeFaces, placeRings, ringsSizeOf } from "./changesLines";

const STAGES = [["review", 9], ["tests", 0], ["install", 1], ["done", 60]] as const;
const stages = STAGES.map(([kind, count]) => ({ id: kind, kind, count }));

it.each([[1116, 500], [740, 500], [340, 290]])("keeps every face inside the card and apart from the next one at %i px", (width, height) => {
  const size = ringsSizeOf(width);
  const face = faceSizeOf(size);
  const rings = placeRings(stages, width, height, size);
  expect(rings.map(({ across }) => across)).toEqual(rings.map(({ across }) => across).sort((a, b) => b - a));
  for (const ring of rings) {
    const places = placeFaces(ring, size, width);
    expect(places.length).toBeLessThanOrEqual(ring.count);
    if (ring.count) expect(places.length).toBeGreaterThan(0);
    places.forEach(({ left, top }, n) => {
      expect(left).toBeGreaterThan(face / 2);
      expect(left).toBeLessThanOrEqual(width - face + 0.01);
      expect(top).toBeGreaterThan(face / 2);
      expect(top).toBeLessThan(ring.y);
      if (n) expect(Math.hypot(left - places[n - 1]!.left, top - places[n - 1]!.top)).toBeGreaterThan(face);
    });
  }
});

it("stands with a single stage", () => {
  const [ring] = placeRings(stages.slice(0, 1), 1116, 500, "wide");
  expect(placeFaces(ring!, "wide", 1116)).toHaveLength(3);
});

it("keeps three on a ring, however many there are", () => {
  const rings = placeRings(stages, 1116, 500, "wide");
  expect(placeFaces(rings[3]!, "wide", 1116)).toHaveLength(3);
  expect(rings[3]!.count).toBe(60);
  expect(placeFaces(rings[0]!, "wide", 1116)).toHaveLength(3);
  expect(placeFaces(rings[2]!, "wide", 1116)).toHaveLength(1);
});
