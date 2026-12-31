import { act } from "@testing-library/react";
import { vi } from "vitest";
import { loadThemeViews } from "./themeViews";

/** Puts on a theme that comes with Lens, with its views; null takes it off. */
export const wearShipped = (id: string | null) => act(() => loadThemeViews({
  list: async () => ({ themes: id ? [{ id, name: id, installation: "shipped" }] : [], snippets: [], root: "" }), readThemeView: vi.fn(),
} as never, id));
