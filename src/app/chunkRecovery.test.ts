// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { installChunkRecovery, isAssetReload, pendingRecovery } from "@/lib/chunkRecovery";

const html = (id: string) => '<script type="module" crossorigin src="./assets/index-' + id + '.js"></script>';
const error = () => new TypeError("Failed to fetch dynamically imported module: " +
  location.origin + "/lens/assets/ExplorerSurface-ahLB4_IN.js");
let uninstall: () => void;
function setup(next: string) {
  history.replaceState(null, "", "/lens/?view=files#docs");
  document.head.innerHTML = html("old12345");
  const reload = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(next)));
  uninstall = installChunkRecovery(reload);
  return reload;
}
afterEach(() => {
  uninstall(); vi.unstubAllGlobals(); sessionStorage.clear(); document.head.innerHTML = "";
});
function fail(reason = error()) {
  window.dispatchEvent(Object.assign(new Event("vite:preloadError"), { payload: reason }));
  return pendingRecovery(reason);
}
it("coalesces missing imports, keeps the route and reloads once across boots", async () => {
  const reload = setup(html("new12345"));
  await Promise.all([fail(), fail()]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(location.href).toMatch(/\/lens\/\?view=files#docs$/);
  uninstall();
  document.head.innerHTML = html("new12345");
  uninstall = installChunkRecovery();
  expect(isAssetReload()).toBe(true);
  uninstall();
  uninstall = installChunkRecovery();
  expect(isAssetReload()).toBe(false);
  uninstall();
  const retry = setup(html("new12345"));
  await fail();
  expect(retry).not.toHaveBeenCalled();
});
it.each([html("old12345"), "<title>Login</title>"])("leaves a non-upgrade failure retryable: %s", async next => {
  const reload = setup(next);
  await fail();
  expect(fetch).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
});
it("does not reload on module evaluation errors or a failed version probe", async () => {
  const reload = setup(html("new12345"));
  await fail(new Error("application error"));
  expect(fetch).not.toHaveBeenCalled();
  vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
  await fail();
  expect(reload).not.toHaveBeenCalled();
});
