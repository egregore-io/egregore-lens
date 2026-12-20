// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { startPhoneApp } from "./phoneBoot";

function fixture() {
  document.head.innerHTML = '<link data-lens-main-style rel="preload" as="style" crossorigin href="/lens/assets/main-12345678.css">';
  document.body.innerHTML = '<div id="root"><section data-lens-boot><span>Opening Lens</span><a href="./">Reload</a></section></div>';
  const root = document.getElementById("root")!;
  const trace = vi.fn();
  const load = vi.fn(async () => { root.textContent = "App"; });
  const done = startPhoneApp(load, trace);
  const link = document.querySelector<HTMLLinkElement>('link[rel="stylesheet"]')!;
  return { root, trace, load, done, link };
}

afterEach(() => {
  document.head.innerHTML = document.body.innerHTML = "";
  vi.useRealTimers();
});

it("starts the app before CSS, retaining the recovery link until style completion", async () => {
  vi.useFakeTimers();
  const { root, trace, load, done, link } = fixture();
  expect(load).toHaveBeenCalledTimes(1);
  expect(root.inert).toBe(true);
  expect(document.querySelector("[data-lens-boot] a")).toBeTruthy();
  await vi.advanceTimersByTimeAsync(5100);
  expect(trace).toHaveBeenCalledWith("css_slow");
  expect(trace).toHaveBeenCalledWith("main_loaded");
  link.dispatchEvent(new Event("load"));
  await done;
  expect(root.inert).toBe(false);
  expect(link.media).toBe("all");
  expect(document.querySelector("[data-lens-boot]")).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
});

it("keeps the recovery link on CSS failure and reports the preload failure", async () => {
  const { done, link, trace, root } = fixture();
  const onFailure = vi.fn();
  window.addEventListener("vite:preloadError", onFailure, { once: true });
  link.dispatchEvent(new Event("error"));
  await expect(done).rejects.toThrow("Unable to preload CSS");
  expect(onFailure).toHaveBeenCalledOnce();
  expect(trace).toHaveBeenCalledWith("css_error");
  expect(root.inert).toBe(true);
  expect(document.querySelector("[data-lens-boot] a")).toBeTruthy();
});
