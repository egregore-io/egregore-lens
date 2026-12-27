// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { openSignInPage, signInUrl } from "./signInPage";

afterEach(() => vi.unstubAllGlobals());

it("takes any provider's page over https and a program's own page on this computer, nothing else", () => {
  for (const good of ["https://login.example/device?code=1", "https://login.example:8443/", "http://localhost:1455/start", "http://127.0.0.1:9/", "http://[::1]:9/"])
    expect(signInUrl(good)).toBe(good);
  for (const bad of ["http://login.example/", "https://name:word@login.example/", "http://localhost.example/", "file:///etc/passwd", "javascript:alert(1)", "lens://x", "", null, undefined, `https://login.example/${"x".repeat(33_000)}`])
    expect(signInUrl(bad)).toBeNull();
});

it("hands only a checked address to the person's browser and says whether one came", async () => {
  const openExternal = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("lensElectron", { openExternal });
  expect(await openSignInPage("https://login.example/?state=1")).toBe(true);
  expect(await openSignInPage("http://login.example/")).toBe(false);
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://login.example/?state=1");
  openExternal.mockRejectedValue(new Error("no browser"));
  expect(await openSignInPage("https://login.example/")).toBe(false);
  vi.stubGlobal("lensElectron", undefined);
  expect(await openSignInPage("https://login.example/")).toBe(false);
});
