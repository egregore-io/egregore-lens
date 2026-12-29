import { expect, it } from "vitest";

it("shares out fallback illustrations independently of order and preserves explicit covers", async () => {
  const { portfolioCovers, COVERS } = await import("../../design/ProjectLandscape");
  const projects = COVERS.map((_, i) => ({ id: String(i * 6), cover: i === 2 ? "Sail" : undefined }));
  const covers = portfolioCovers(projects);
  expect(new Set(covers.values()).size).toBe(COVERS.length);
  expect(covers.get("12")).toBe("Sail");
  expect(portfolioCovers([...projects].reverse())).toEqual(covers);
});
