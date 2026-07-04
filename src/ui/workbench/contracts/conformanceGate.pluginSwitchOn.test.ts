/**
 * P1-9 — Wave-1 gate switch-on.
 *
 * New direct extension registrations must not bypass the manifest-fed plugin
 * path. Existing builtins are grandfathered in bundled.ts until wave 2 ports
 * them to manifests.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ComponentType } from "react";
import type { ExtensionHost, ExtensionMeta } from "@/ports";
import {
  registerBundledExtension,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";

const Icon: ComponentType<{ className?: string }> = () => null;

function meta(id: string): ExtensionMeta {
  return {
    id,
    name: "Test",
    description: "unit test extension",
    status: "installed",
    Icon,
  };
}

const INSTALLED = [
  "lens.action-board",
  "lens.direct-main",
  "lens.direct-command",
  "lens.direct-command-ok",
  "lens.header-right-side",
  "lens.fake-legacy",
];

afterEach(async () => {
  for (const id of INSTALLED) {
    await unregisterExtension(id);
  }
});

describe("P1-9 — direct extension registration gate", () => {
  it("rejects a new direct main surface that did not come from a manifest", () => {
    const install = (host: ExtensionHost) => {
      host.surfaces.register({
        id: "main",
        label: "Main",
        description: "direct main surface",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        Render: () => null,
      });
    };

    expect(() => registerBundledExtension(meta("lens.direct-main"), install))
      .toThrow(
        /\[plugin-gate\] lens\.direct-main: surfaces\.register\("main"\).*manifest-fed plugin path/s,
      );
  });

  it("grandfathers only the known legacy bundled ids for direct main surfaces", () => {
    const install = (host: ExtensionHost) => {
      host.surfaces.register({
        id: "main",
        label: "Main",
        description: "legacy main surface",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "offset",
        Render: () => null,
      });
    };

    expect(() =>
      registerBundledExtension(meta("lens.action-board"), install, {
        source: "legacy-builtin",
      }),
    ).not.toThrow();
    expect(() =>
      registerBundledExtension(meta("lens.fake-legacy"), install, {
        source: "legacy-builtin",
      }),
    ).toThrow(
      /\[plugin-gate\] lens\.fake-legacy: surfaces\.register\("main"\).*manifest-fed plugin path/s,
    );
  });

  it("rejects a direct command id that is not prefixed by the plugin id", () => {
    const install = (host: ExtensionHost) => {
      host.commands.register({
        id: "open-main",
        label: "Open main",
        run: () => {},
      });
    };

    expect(() => registerBundledExtension(meta("lens.direct-command"), install))
      .toThrow(
        /\[plugin-gate\] lens\.direct-command: commands\.register\("open-main"\).*"lens\.direct-command:"/s,
      );
  });

  it("allows a direct command id when it is explicitly plugin-namespaced", () => {
    const extension = registerBundledExtension(
      meta("lens.direct-command-ok"),
      (host) => {
        host.commands.register({
          id: "lens.direct-command-ok:open-main",
          label: "Open main",
          run: () => {},
        });
      },
    );

    expect(extension.commands.map((command) => command.id)).toEqual([
      "lens.direct-command-ok:open-main",
    ]);
  });

  it("rejects HeaderRightControls on non-main extension surfaces at registration", () => {
    const install = (host: ExtensionHost) => {
      host.surfaces.register({
        id: "side-seat",
        label: "Side Seat",
        description: "right-zone seat in the wrong region",
        preferredChrome: "inspector",
        preferredSlot: "right",
        HeaderRightControls: () => null,
        Render: () => null,
      });
    };

    expect(() => registerBundledExtension(meta("lens.header-right-side"), install))
      .toThrow(
        /surface "side-seat" declares HeaderRightControls but does not occupy main/,
      );
  });
});
