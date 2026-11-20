// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePluginLogo } from "../pluginLogo";

afterEach(cleanup);

describe("plugin logo", () => {
  const assets = { "../../plugins/test.brand/assets/logo.svg": "/assets/logo-hash.svg" };

  it("uses the generic placeholder only when no logo is declared", () => {
    const Icon = resolvePluginLogo("test.brand", undefined, assets);
    const { container } = render(<Icon className="test-icon" data-swap="glyph" />);
    expect(container.textContent).toBe("⬡");
    expect(container.firstElementChild?.getAttribute("data-swap")).toBe("glyph");
  });

  it("resolves only this plugin's asset and preserves chrome props", () => {
    const Icon = resolvePluginLogo("test.brand", "assets/logo.svg", assets);
    const { container } = render(<Icon className="test-icon" data-swap="glyph" />);
    const mark = container.firstElementChild as HTMLElement;
    expect(mark.textContent).toBe("");
    expect(mark.classList.contains("test-icon")).toBe(true);
    expect(mark.getAttribute("data-swap")).toBe("glyph");
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.style.maskImage).toBe('url("/assets/logo-hash.svg")');
    expect(mark.querySelector("svg, script")).toBeNull();
  });

  it("fails loudly rather than disguising a missing or foreign logo as a placeholder", () => {
    expect(() => resolvePluginLogo("test.other", "assets/logo.svg", assets)).toThrow(/logo/);
    expect(() => resolvePluginLogo("test.brand", "assets/missing.svg", assets)).toThrow(/logo/);
  });
});
