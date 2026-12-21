// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LensRuntimeProvider } from "@/runtime";
import {
  PhoneNotificationOptIn,
  resetPhonePushRegistrationForTests,
  urlBase64ToUint8Array,
  usePhoneNeedsYouPush,
} from "./phoneWebPush";
import { NeedsYouBadge } from "@/ui/extensions/projects-dashboard/NeedsYouBadge";
import type { NeedsYouItem, NeedsYouListResult } from "@/runtime/implementations/tauriDomains";

const TEST_VAPID_PUB_BYTES = new Uint8Array(65).fill(7);
TEST_VAPID_PUB_BYTES[0] = 0x04;
const TEST_VAPID_PUB_B64 = Buffer.from(TEST_VAPID_PUB_BYTES)
  .toString("base64")
  .replace(/\+/g, "-")
  .replace(/\//g, "_")
  .replace(/=+$/g, "");

const OTHER_VAPID_PUB_BYTES = new Uint8Array(65).fill(9);
OTHER_VAPID_PUB_BYTES[0] = 0x04;

function makeMockSubscription(
  endpoint = "https://fcm.googleapis.com/fcm/send/phone-sub-1",
  appServerKey: Uint8Array = TEST_VAPID_PUB_BYTES,
) {
  const unsubscribe = vi.fn(async () => true);
  return {
    endpoint,
    options: { userVisibleOnly: true, applicationServerKey: appServerKey.buffer },
    toJSON: () => ({
      endpoint,
      keys: {
        p256dh: "B" + "A".repeat(86),
        auth: "AAAAAAAAAAAAAAAAAAAAAA",
      },
    }),
    getKey: () => null,
    unsubscribe,
  };
}

function loadNeedsYouWorker(options: {
  clients: Array<{
    url: string;
    visibilityState?: string;
    focused?: boolean;
    frameType?: string;
    focus?: ReturnType<typeof vi.fn>;
    postMessage?: ReturnType<typeof vi.fn>;
  }>;
}) {
  const listeners = new Map<string, (event: any) => void>();
  const showNotification = vi.fn(async () => {});
  const openWindow = vi.fn(async () => null);
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => {});
  const scope = "https://relay.example/lens/";

  const selfObj = {
    registration: {
      scope,
      showNotification,
    },
    clients: {
      matchAll: vi.fn(async () => options.clients),
      openWindow,
      claim,
    },
    skipWaiting,
    addEventListener: (type: string, fn: (event: any) => void) => {
      listeners.set(type, fn);
    },
  };

  const workerPath = resolve(process.cwd(), "public/needs-you-worker.js");
  const code = readFileSync(workerPath, "utf8");
  const context = vm.createContext({
    self: selfObj,
    URL,
    encodeURIComponent,
  });
  vm.runInContext(code, context);

  async function dispatch(type: string, eventInit: Record<string, any>) {
    const handler = listeners.get(type);
    expect(handler).toBeTypeOf("function");
    let pending: Promise<unknown> | undefined;
    handler!({
      ...eventInit,
      waitUntil: (promise: Promise<unknown>) => {
        pending = promise;
      },
    });
    if (pending) await pending;
  }

  return { dispatch, showNotification, openWindow, skipWaiting, claim };
}

describe("public/needs-you-worker.js", () => {
  it("suppresses push notification when the Lens phone app is in the foreground", async () => {
    const worker = loadNeedsYouWorker({
      clients: [{ url: "https://relay.example/lens/", visibilityState: "visible", focused: true }],
    });
    await worker.dispatch("push", {
      data: {
        json: () => ({ id: "ny_1", kind: "decision", reason: "Ship tonight?" }),
      },
    });
    expect(worker.showNotification).not.toHaveBeenCalled();
  });

  it("shows a deduped notification when the phone app is backgrounded or closed", async () => {
    const worker = loadNeedsYouWorker({
      clients: [{ url: "https://relay.example/lens/", visibilityState: "hidden", focused: false }],
    });
    await worker.dispatch("push", {
      data: {
        json: () => ({ id: "ny_42", kind: "decision", reason: "Approve v14 release?" }),
      },
    });
    expect(worker.showNotification).toHaveBeenCalledWith(
      "Lens · Decision",
      expect.objectContaining({
        body: "Approve v14 release?",
        tag: "lens-needs-you:ny_42",
        renotify: false,
        icon: "/lens/lens-mobile-512.png",
        data: { id: "ny_42", kind: "decision" },
      }),
    );
  });

  it("focuses and messages an open backgrounded window on notification click", async () => {
    const focus = vi.fn(async () => {});
    const postMessage = vi.fn();
    const close = vi.fn();
    const worker = loadNeedsYouWorker({
      clients: [
        {
          url: "https://relay.example/lens/",
          visibilityState: "hidden",
          frameType: "top-level",
          focus,
          postMessage,
        },
      ],
    });
    await worker.dispatch("notificationclick", {
      notification: {
        tag: "lens-needs-you:ny_42",
        data: { id: "ny_42", kind: "decision" },
        close,
      },
    });
    expect(close).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({ type: "lens:needsYouOpen", itemId: "ny_42" });
    expect(worker.openWindow).not.toHaveBeenCalled();
  });

  it("opens the PWA deep link when notification is tapped while app is closed", async () => {
    const close = vi.fn();
    const worker = loadNeedsYouWorker({ clients: [] });
    await worker.dispatch("notificationclick", {
      notification: {
        tag: "lens-needs-you:decision:dec_99",
        data: { id: "decision:dec_99", kind: "decision" },
        close,
      },
    });
    expect(close).toHaveBeenCalledOnce();
    expect(worker.openWindow).toHaveBeenCalledWith(
      "https://relay.example/lens/?needsYou=decision%3Adec_99",
    );
  });
});

describe("PhoneNotificationOptIn & usePhoneNeedsYouPush", () => {
  const swListeners = new Set<(event: MessageEvent) => void>();
  let currentSub: ReturnType<typeof makeMockSubscription> | null = null;
  let subscribeMock: ReturnType<typeof vi.fn>;
  let getSubscriptionMock: ReturnType<typeof vi.fn>;
  let getNotificationsMock: ReturnType<typeof vi.fn>;
  let permissionState: NotificationPermission = "default";
  let requestPermissionMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    swListeners.clear();
    currentSub = null;
    permissionState = "default";
    localStorage.clear();
    resetPhonePushRegistrationForTests();
    document.documentElement.setAttribute("data-lens-mobile", "");
    document.documentElement.setAttribute("data-lens-phone", "");

    subscribeMock = vi.fn(async () => {
      currentSub = makeMockSubscription();
      return currentSub;
    });
    getSubscriptionMock = vi.fn(async () => currentSub);
    getNotificationsMock = vi.fn(async () => []);
    const registration = {
      pushManager: {
        getSubscription: getSubscriptionMock,
        subscribe: subscribeMock,
      },
      getNotifications: getNotificationsMock,
    };

    Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
    Object.defineProperty(window, "matchMedia", {
      value: vi.fn((query: string) => ({
        matches: true,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
      configurable: true,
    });
    Object.defineProperty(window, "PushManager", { value: function PushManager() {}, configurable: true });
    requestPermissionMock = vi.fn(async () => {
      permissionState = "granted";
      return permissionState;
    });
    Object.defineProperty(window, "Notification", {
      value: Object.defineProperty(
        { requestPermission: requestPermissionMock },
        "permission",
        { get: () => permissionState, configurable: true },
      ),
      configurable: true,
    });
    Object.defineProperty(navigator, "serviceWorker", {
      value: {
        register: vi.fn(async () => registration),
        ready: Promise.resolve(registration),
        addEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.add(fn),
        removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => swListeners.delete(fn),
      },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    document.documentElement.removeAttribute("data-lens-mobile");
    document.documentElement.removeAttribute("data-lens-phone");
    window.history.replaceState(null, "", "/");
  });

  it("renders nothing on desktop (without data-lens-mobile)", () => {
    document.documentElement.removeAttribute("data-lens-mobile");
    const runtime = {
      actionItems: {
        getNeedsYouPushVapidKey: vi.fn(),
        subscribeNeedsYouPush: vi.fn(),
        unsubscribeNeedsYouPush: vi.fn(),
      },
    } as never;
    const { container } = render(
      <LensRuntimeProvider runtime={runtime}>
        <PhoneNotificationOptIn />
      </LensRuntimeProvider>,
    );
    expect(container.textContent).toBe("");
  });

  it("subscribes with VAPID key on opt-in and unsubscribes on toggle off", async () => {
    const getNeedsYouPushVapidKey = vi.fn(async () => ({
      public_key: TEST_VAPID_PUB_B64,
      subscription_count: 0,
    }));
    const subscribeNeedsYouPush = vi.fn(async () => ({ ok: true, subscription_count: 1 }));
    const unsubscribeNeedsYouPush = vi.fn(async () => ({ ok: true, removed: true, subscription_count: 0 }));
    const runtime = {
      actionItems: {
        getNeedsYouPushVapidKey,
        subscribeNeedsYouPush,
        unsubscribeNeedsYouPush,
      },
    } as never;

    render(
      <LensRuntimeProvider runtime={runtime}>
        <PhoneNotificationOptIn />
      </LensRuntimeProvider>,
    );

    const btn = screen.getByRole("button", { name: "Turn on phone notifications" });
    fireEvent.click(btn);

    await waitFor(() => {
      expect(subscribeNeedsYouPush).toHaveBeenCalledWith(
        expect.objectContaining({
          endpoint: "https://fcm.googleapis.com/fcm/send/phone-sub-1",
          p256dh: "B" + "A".repeat(86),
          auth: "AAAAAAAAAAAAAAAAAAAAAA",
        }),
      );
    });
    expect(subscribeMock).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(TEST_VAPID_PUB_B64),
    });
    expect(screen.getByRole("button", { name: "Turn off phone notifications" })).toBeTruthy();

    // Toggle off unsubscribes browser + desktop
    fireEvent.click(screen.getByRole("button", { name: "Turn off phone notifications" }));
    await waitFor(() => {
      expect(unsubscribeNeedsYouPush).toHaveBeenCalledWith({
        endpoint: "https://fcm.googleapis.com/fcm/send/phone-sub-1",
      });
    });
    expect(screen.getByRole("button", { name: "Turn on phone notifications" })).toBeTruthy();
  });

  it("re-subscribes cleanly when desktop VAPID key has rotated", async () => {
    const staleSub = makeMockSubscription("https://fcm.googleapis.com/fcm/send/stale", OTHER_VAPID_PUB_BYTES);
    currentSub = staleSub;
    permissionState = "granted";

    const getNeedsYouPushVapidKey = vi.fn(async () => ({
      public_key: TEST_VAPID_PUB_B64,
      subscription_count: 0,
    }));
    const subscribeNeedsYouPush = vi.fn(async () => ({ ok: true, subscription_count: 1 }));
    const unsubscribeNeedsYouPush = vi.fn(async () => ({ ok: true, removed: true, subscription_count: 0 }));
    const runtime = {
      actionItems: {
        getNeedsYouPushVapidKey,
        subscribeNeedsYouPush,
        unsubscribeNeedsYouPush,
      },
    } as never;

    render(
      <LensRuntimeProvider runtime={runtime}>
        <PhoneNotificationOptIn />
      </LensRuntimeProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Turn on phone notifications" }));

    await waitFor(() => {
      expect(staleSub.unsubscribe).toHaveBeenCalledOnce();
      expect(subscribeMock).toHaveBeenCalledOnce();
      expect(subscribeNeedsYouPush).toHaveBeenCalledOnce();
    });
  });

  it("opens the exact Needs-you item from a cold ?needsYou= deep link and clears the query param", async () => {
    window.history.replaceState(null, "", "/lens/?needsYou=ny_second");
    const items: NeedsYouItem[] = [
      {
        id: "ny_first",
        ref: "",
        type: "conversation",
        status: "open",
        project_id: null,
        project_name: null,
        agent_id: "triage",
        agent_name: "triage",
        reason: "First older item",
        detail: "",
        link: "",
        dedupe_key: "d1",
        version_key: "",
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
        revision: 1,
        request_count: 1,
        resolved_at: null,
        resolved_by: null,
        resolution_reason: "",
        decision: null,
        conversation: {
          agent_id: "triage",
          agent_name: "triage",
          session_id: null,
          message_id: null,
          gateway_url: null,
          link: "",
          ask_user: null,
          ask_user_set_id: null,
        },
        action: null,
        metadata: {},
      },
      {
        id: "ny_second",
        ref: "",
        type: "action",
        status: "open",
        project_id: null,
        project_name: null,
        agent_id: "verifier",
        agent_name: "verifier",
        reason: "Exact tapped item",
        detail: "",
        link: "",
        dedupe_key: "d2",
        version_key: "",
        created_at: 1_700_000_060_000,
        updated_at: 1_700_000_060_000,
        revision: 1,
        request_count: 1,
        resolved_at: null,
        resolved_by: null,
        resolution_reason: "",
        decision: null,
        conversation: null,
        action: {
          action_kind: "general",
          command: null,
          cwd: null,
          sign_in_url: null,
          gateway_url: null,
          link: "",
          verification_status: null,
          verification_detail: "",
        },
        metadata: {},
      },
    ];
    const listNeedsYou = vi.fn(async (): Promise<NeedsYouListResult> => ({
      items,
      counts: { total: 2, decision: 0, conversation: 1, action: 1 },
      has_more: false,
      limit: 50,
    }));
    const runtime = {
      actionItems: {
        listNeedsYou,
        resolveNeedsYou: vi.fn(),
        getNeedsYouPushVapidKey: vi.fn(async () => ({ public_key: TEST_VAPID_PUB_B64, subscription_count: 0 })),
        subscribeNeedsYouPush: vi.fn(),
        unsubscribeNeedsYouPush: vi.fn(),
      },
    } as never;

    render(
      <LensRuntimeProvider runtime={runtime}>
        <NeedsYouBadge requests={[]} />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("Exact tapped item")).toBeTruthy();
    });
    expect(window.location.search).toBe("");
    // Opt-in toggle is visible inside the phone sheet too.
    expect(screen.getByRole("button", { name: "Turn on phone notifications" })).toBeTruthy();
  });

  it("opens the newly arriving item on SW lens:needsYouOpen message after refetch", async () => {
    let phase = 0;
    const itemA: NeedsYouItem = {
      id: "ny_a",
      ref: "",
      type: "action",
      status: "open",
      project_id: null,
      project_name: null,
      agent_id: "verifier",
      agent_name: "verifier",
      reason: "Earlier item",
      detail: "",
      link: "",
      dedupe_key: "da",
      version_key: "",
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_000_000,
      revision: 1,
      request_count: 1,
      resolved_at: null,
      resolved_by: null,
      resolution_reason: "",
      decision: null,
      conversation: null,
      action: {
        action_kind: "general",
        command: null,
        cwd: null,
        sign_in_url: null,
        gateway_url: null,
        link: "",
        verification_status: null,
        verification_detail: "",
      },
      metadata: {},
    };
    const itemB: NeedsYouItem = { ...itemA, id: "ny_b", dedupe_key: "db", reason: "Arrived while backgrounded", created_at: 1_700_000_100_000 };

    const listNeedsYou = vi.fn(async (): Promise<NeedsYouListResult> => {
      const items = phase === 0 ? [itemA] : [itemA, itemB];
      return {
        items,
        counts: { total: items.length, decision: 0, conversation: 0, action: items.length },
        has_more: false,
        limit: 50,
      };
    });
    const runtime = {
      actionItems: {
        listNeedsYou,
        resolveNeedsYou: vi.fn(),
        getNeedsYouPushVapidKey: vi.fn(async () => ({ public_key: TEST_VAPID_PUB_B64, subscription_count: 0 })),
        subscribeNeedsYouPush: vi.fn(),
        unsubscribeNeedsYouPush: vi.fn(),
      },
    } as never;

    render(
      <LensRuntimeProvider runtime={runtime}>
        <NeedsYouBadge requests={[]} />
      </LensRuntimeProvider>,
    );
    await waitFor(() => expect(listNeedsYou).toHaveBeenCalledTimes(1));

    // Simulate itemB arriving on backend while app was backgrounded, then user taps its notification.
    phase = 1;
    await act(async () => {
      for (const listener of swListeners) {
        listener({
          data: { type: "lens:needsYouOpen", itemId: "ny_b" },
          origin: window.location.origin,
          source: { scriptURL: new URL("/lens/needs-you-worker.js", window.location.origin).href },
        } as unknown as MessageEvent);
      }
    });

    await waitFor(() => {
      expect(screen.getByText("Arrived while backgrounded")).toBeTruthy();
    });
  });

  it("ignores spoofed SW messages from unexpected scriptURL", async () => {
    const onOpen = vi.fn();
    function Harness() {
      usePhoneNeedsYouPush(true, 1, true, onOpen);
      return null;
    }
    render(
      <LensRuntimeProvider runtime={{} as never}>
        <Harness />
      </LensRuntimeProvider>,
    );
    for (const listener of swListeners) {
      listener({
        data: { type: "lens:needsYouOpen", itemId: "ny_1" },
        origin: window.location.origin,
        source: { scriptURL: new URL("/other-worker.js", window.location.origin).href },
      } as unknown as MessageEvent);
    }
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("shows a visible diagnostic reason on mobile instead of returning null when PushManager is unavailable", () => {
    const originalPushManager = (window as unknown as Record<string, unknown>).PushManager;
    delete (window as unknown as Record<string, unknown>).PushManager;
    try {
      const runtime = {
        actionItems: {
          getNeedsYouPushVapidKey: vi.fn(),
          subscribeNeedsYouPush: vi.fn(),
          unsubscribeNeedsYouPush: vi.fn(),
        },
      } as never;
      render(
        <LensRuntimeProvider runtime={runtime}>
          <PhoneNotificationOptIn />
        </LensRuntimeProvider>,
      );
      const btn = screen.getByRole("button", { name: "Phone notifications unavailable" }) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      expect(screen.getByRole("status").textContent).toContain("Web Push");
    } finally {
      Object.defineProperty(window, "PushManager", { value: originalPushManager, configurable: true });
    }
  });
});
