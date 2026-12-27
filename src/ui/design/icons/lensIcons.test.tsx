// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { ReactElement } from "react";
import { ChevronDown, Clock3, Home, Pin, Play, Star, Trash2 } from "lucide-react";
import * as stock from "lucide-stock";

afterEach(cleanup);
const svg = (icon: ReactElement) => render(icon).container.querySelector("svg")!;

it("puts Lens's shapes behind the usual imports, with their names, size, class and label", () => {
  const trash = svg(<Trash2 size={14} className="mine" aria-label="Delete" />);
  expect([...trash.classList]).toEqual(expect.arrayContaining(["lucide", "lucide-trash-2", "mine"]));
  expect([trash.getAttribute("width"), trash.getAttribute("aria-label"), trash.getAttribute("aria-hidden")]).toEqual(["14", "Delete", null]);
  expect(trash.querySelector("path")?.getAttribute("fill")).toBe("currentColor");
  expect(trash.innerHTML).not.toBe(svg(<stock.Trash2 />).innerHTML);
  expect(svg(<Clock3 />).classList.contains("lucide-clock-3")).toBe(true);
  expect(svg(<Home />).classList.contains("lucide-house")).toBe(true);
  expect(svg(<ChevronDown strokeWidth={1} />).querySelector("path")?.getAttribute("stroke-linecap")).toBe("butt");
});

it("keeps marks that show on and off as outlines until they are filled", () => {
  const off = svg(<Pin fill="none" />);
  expect(off.getAttribute("fill")).toBe("none");
  expect(off.querySelector("path")?.hasAttribute("fill")).toBe(false);
  expect(svg(<Pin fill="currentColor" />).getAttribute("fill")).toBe("currentColor");
  expect(svg(<Play fill="none" />).querySelector("path")?.hasAttribute("fill")).toBe(false);
  expect(svg(<Play fill="currentColor" />).getAttribute("fill")).toBe("currentColor");
  expect(Star).toBe(stock.Star);
});
