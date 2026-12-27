// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as domains from "@/runtime/implementations/tauriDomains";
import { registerBundledExtension, setRegisteredExtensionDisabled, unregisterExtension } from "@/stores/extensions/extensionHost";
import { useReportPluginsOff } from "./reportPluginsOff";

afterEach(async () => { cleanup(); vi.restoreAllMocks(); await unregisterExtension("lens.sample"); });

it("tells which plugins are off, once per change, and only from the main window", () => {
  const tell = vi.spyOn(domains, "setPluginsOff").mockResolvedValue(undefined);
  registerBundledExtension({ id: "lens.sample", name: "Sample" } as never, () => {});
  const other = renderHook(() => useReportPluginsOff(false));
  expect(tell).not.toHaveBeenCalled();
  other.unmount();
  renderHook(() => useReportPluginsOff(true));
  expect(tell.mock.calls).toEqual([[[]]]);
  act(() => setRegisteredExtensionDisabled("lens.sample", true));
  act(() => setRegisteredExtensionDisabled("lens.sample", true));
  expect(tell.mock.calls.slice(1)).toEqual([[["lens.sample"]]]);
  act(() => setRegisteredExtensionDisabled("lens.sample", false));
  expect(tell).toHaveBeenLastCalledWith([]);
});
