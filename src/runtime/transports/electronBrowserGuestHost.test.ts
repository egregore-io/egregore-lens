import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { createBrowserGuestHost } = require("../../../electron/browserGuestHost.cjs") as {
  createBrowserGuestHost: (options?: BrowserGuestHostOptions) => BrowserGuestHost;
};

type BrowserGuestHost = {
  resolveGuest(binding: BrowserGuestBinding): BrowserGuestHandle;
  dispose(identity: string, surfaceId?: string): void;
  guestCount(): number;
};

type BrowserGuestHandle = {
  identity: string;
  partition: string;
  attach(surfaceId: string, host?: unknown): void;
  detach(surfaceId: string): void;
};

type BrowserGuestBinding = {
  guest: {
    source: { kind: "url"; url: string } | { kind: "artifact"; scope: "lens" | "project"; path: string };
    allowlistScope: string;
    agentDrivable?: boolean;
  };
};

type BrowserGuestHostOptions = {
  allowedAllowlistScopes?: Record<string, {
    sourceKinds: Array<"url" | "artifact">;
    artifactScopes?: Array<"lens" | "project">;
    durable?: boolean;
  }>;
  artifactRoots?: Partial<Record<"lens" | "project", string>>;
  artifactUrlForPath?: (scope: "lens" | "project", realpath: string) => string;
  realpathSync?: (path: string) => string;
  createGuest?: (input: {
    identity: string;
    partition: string;
    url: string;
    webPreferences: Record<string, unknown>;
  }) => FakeGuest;
  electronSession?: {
    fromPartition: (partition: string) => {
      setPermissionRequestHandler: (
        handler: (
          webContents: unknown,
          permission: string,
          callback: (allowed: boolean) => void,
        ) => void,
      ) => void;
      setPermissionCheckHandler?: (handler: () => boolean) => void;
    };
  };
  ttlMs?: number;
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (timer: unknown) => void;
};

type FakeGuest = {
  webContents: {
    isDestroyed?: () => boolean;
    on: (event: string, handler: (...args: unknown[]) => void) => void;
    setWindowOpenHandler?: (handler: () => { action: "deny" }) => void;
    destroy?: () => void;
  };
  attachTo?: (host: unknown) => void;
  detachFrom?: (host: unknown) => void;
  destroy?: () => void;
};

function urlBinding(url = "https://example.com/a/../b#frag"): BrowserGuestBinding {
  return {
    guest: {
      source: { kind: "url", url },
      allowlistScope: "browser:url",
      agentDrivable: true,
    },
  };
}

function artifactBinding(path = "/repo/docs/index.html"): BrowserGuestBinding {
  return {
    guest: {
      source: { kind: "artifact", scope: "project", path },
      allowlistScope: "artifact:project",
    },
  };
}

function createFakeGuestFactory() {
  const created: Array<{
    input: {
      identity: string;
      partition: string;
      url: string;
      webPreferences: Record<string, unknown>;
    };
    events: string[];
    destroyed: boolean;
    attachedHosts: unknown[];
    detachedHosts: unknown[];
  }> = [];
  const createGuest = vi.fn((input) => {
    const record = {
      input,
      events: [] as string[],
      destroyed: false,
      attachedHosts: [] as unknown[],
      detachedHosts: [] as unknown[],
    };
    created.push(record);
    return {
      webContents: {
        isDestroyed: () => false,
        on(event: string) {
          record.events.push(event);
        },
        setWindowOpenHandler(handler: () => { action: "deny" }) {
          expect(handler()).toEqual({ action: "deny" });
        },
      },
      attachTo(host: unknown) {
        record.attachedHosts.push(host);
      },
      detachFrom(host: unknown) {
        record.detachedHosts.push(host);
      },
      destroy() {
        record.destroyed = true;
      },
    };
  });
  return { createGuest, created };
}

describe("browserGuestHost", () => {
  it("canonicalizes URL identity, derives partition, hardens one guest, and reuses it across surfaces", () => {
    const { createGuest, created } = createFakeGuestFactory();
    const host = createBrowserGuestHost({ createGuest });

    const first = host.resolveGuest(urlBinding());
    first.attach("surface-a", "host-a");
    const second = host.resolveGuest(urlBinding("https://example.com/b"));
    second.attach("surface-b", "host-b");

    expect(first.identity).toBe("url:https://example.com/b");
    expect(second.identity).toBe(first.identity);
    expect(first.partition).toMatch(/^persist:lens-browser:[a-f0-9]{16}$/);
    expect(createGuest).toHaveBeenCalledTimes(1);
    expect(created[0]?.input).toMatchObject({
      identity: "url:https://example.com/b",
      url: "https://example.com/b",
    });
    expect(created[0]?.input.partition).toBe(first.partition);
    expect(created[0]?.input.webPreferences).toMatchObject({
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    });
    expect(created[0]?.events).toEqual([
      "will-navigate",
      "will-frame-navigate",
      "will-redirect",
    ]);
    expect(created[0]?.attachedHosts).toEqual(["host-a", "host-b"]);
  });

  it("keeps one session per site: every page of an origin shares a partition, other origins do not", () => {
    const { createGuest } = createFakeGuestFactory();
    const host = createBrowserGuestHost({ createGuest });
    const partition = (url: string) => host.resolveGuest(urlBinding(url)).partition;
    // A login on /login must still be there on /dashboard and after a remount there.
    expect(partition("http://erp.localhost/dashboard")).toBe(partition("http://erp.localhost/login"));
    expect(partition("http://erp.localhost/orders?page=2")).toBe(partition("http://erp.localhost/login"));
    expect(partition("https://erp.localhost/login")).not.toBe(partition("http://erp.localhost/login"));
    expect(partition("http://erp.localhost:8080/login")).not.toBe(partition("http://erp.localhost/login"));
    expect(partition("http://nexus.localhost/")).not.toBe(partition("http://erp.localhost/"));
    expect(partition("http://erp.localhost/")).toMatch(/^persist:lens-browser:[a-f0-9]{16}$/);
  });

  it("installs default-deny permission handlers on each host-issued partition", () => {
    const requestHandlers: Array<
      (
        webContents: unknown,
        permission: string,
        callback: (allowed: boolean) => void,
      ) => void
    > = [];
    const checkHandlers: Array<() => boolean> = [];
    const { createGuest } = createFakeGuestFactory();
    const host = createBrowserGuestHost({
      createGuest,
      electronSession: {
        fromPartition(partition) {
          expect(partition).toMatch(/^persist:lens-browser:[a-f0-9]{16}$/);
          return {
            setPermissionRequestHandler(handler) {
              requestHandlers.push(handler);
            },
            setPermissionCheckHandler(handler) {
              checkHandlers.push(handler);
            },
          };
        },
      },
    });

    host.resolveGuest(urlBinding("https://example.com/"));

    let requested = true;
    requestHandlers[0]?.({}, "media", (allowed) => {
      requested = allowed;
    });
    expect(requested).toBe(false);
    expect(checkHandlers[0]?.()).toBe(false);
  });

  it("rejects unknown allowlist scopes and invalid URL sources before creating guests", () => {
    const { createGuest } = createFakeGuestFactory();
    const host = createBrowserGuestHost({ createGuest });

    expect(() =>
      host.resolveGuest({ guest: { ...urlBinding().guest, allowlistScope: "unknown" } }),
    ).toThrow(/unknown allowlistScope/i);
    expect(() => host.resolveGuest(urlBinding("file:///tmp/index.html"))).toThrow(
      /invalid url/i,
    );
    expect(createGuest).not.toHaveBeenCalled();
  });

  it("validates artifact realpath scope, rejects traversal and non-loopback artifact URLs", () => {
    const { createGuest } = createFakeGuestFactory();
    const host = createBrowserGuestHost({
      createGuest,
      artifactRoots: { project: "/repo" },
      realpathSync: (path) => path.replace("/repo/docs/../secret", "/secret"),
      artifactUrlForPath: () => "https://example.com/artifact",
    });

    expect(() => host.resolveGuest(artifactBinding("/repo/docs/../secret"))).toThrow(
      /outside project artifact root/i,
    );
    expect(() => host.resolveGuest(artifactBinding("/repo/docs/index.html"))).toThrow(
      /non-loopback artifact URL/i,
    );
    expect(createGuest).not.toHaveBeenCalled();
  });

  it("rejects mismatched artifact scope policy and creates loopback artifact guests", () => {
    const { createGuest, created } = createFakeGuestFactory();
    const host = createBrowserGuestHost({
      createGuest,
      artifactRoots: { project: "/repo" },
      realpathSync: (path) => path,
      artifactUrlForPath: (_scope, realpath) =>
        `http://127.0.0.1:44991/artifacts/project/${encodeURIComponent(realpath)}`,
    });

    expect(() =>
      host.resolveGuest({
        guest: {
          source: { kind: "artifact", scope: "lens", path: "/repo/docs/index.html" },
          allowlistScope: "artifact:project",
        },
      }),
    ).toThrow(/mismatched source\/scope/i);

    const handle = host.resolveGuest(artifactBinding());
    expect(handle.identity).toBe("artifact:project:/repo/docs/index.html");
    expect(created[0]?.input.url).toBe(
      "http://127.0.0.1:44991/artifacts/project/%2Frepo%2Fdocs%2Findex.html",
    );
  });

  it("detaches per surface and destroys only after last-surface TTL expiry", () => {
    let scheduled: () => void = () => {
      throw new Error("TTL callback was not scheduled");
    };
    const { createGuest, created } = createFakeGuestFactory();
    const host = createBrowserGuestHost({
      createGuest,
      setTimeout: (callback) => {
        scheduled = callback;
        return "timer";
      },
      clearTimeout: vi.fn(),
      ttlMs: 25,
    });

    const first = host.resolveGuest(urlBinding("https://example.com/"));
    first.attach("surface-a", "host-a");
    first.attach("surface-b", "host-b");
    first.detach("surface-a");
    host.dispose(first.identity, "surface-b");

    expect(created[0]?.destroyed).toBe(false);
    expect(host.guestCount()).toBe(1);

    scheduled?.();

    expect(created[0]?.destroyed).toBe(true);
    expect(host.guestCount()).toBe(0);
    expect(created[0]?.detachedHosts).toEqual(["host-a", "host-b"]);
  });
});
