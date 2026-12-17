// @vitest-environment jsdom
// T-1758: banner silences are shared through the Nexus plugin backend, so a
// silence set on one Lens client (desktop) applies on another (the phone).
// Each client keeps its local copy as cache and fallback.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BannerSilenceProvider,
  BannerSilenceStore,
  isBannerSilenced,
  mergeBannerSilenceRecords,
  normalizeBannerSilenceRecord,
  useBannerSilences,
  type BannerSilenceBackend,
  type BannerSilenceRecord,
  type BannerSilenceStorage,
} from "./bannerSilence";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** One fake plugin backend: the same merge rule as banner_silence.py. */
function fakeBackend() {
  let record: BannerSilenceRecord = {};
  let up = true;
  const calls: string[] = [];
  const backend: BannerSilenceBackend = {
    async invoke<T>(verb: string, args?: Record<string, unknown>): Promise<T> {
      calls.push(verb);
      if (!up) throw new Error("nexus backend unreachable");
      if (verb === "banner_silence_set") {
        record = mergeBannerSilenceRecords(record, normalizeBannerSilenceRecord(args?.entries));
      } else if (verb !== "banner_silence_get") {
        throw new Error(`unexpected ${verb}`);
      }
      return { entries: JSON.parse(JSON.stringify(record)) } as T;
    },
  };
  return {
    backend,
    calls,
    record: () => record,
    setUp: (value: boolean) => { up = value; },
  };
}

/** A client's own local storage (two devices never share one). */
function memoryStorage(): BannerSilenceStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

const SIG = "gateway recording retryable: upstream_unavailable";

function Probe({ id }: { id: string }) {
  const silences = useBannerSilences();
  return (
    <span data-testid={id}>
      {isBannerSilenced(silences, "recording-paused", SIG, Date.now()) ? "silenced" : "shown"}
    </span>
  );
}

function twoClients() {
  const shared = fakeBackend();
  const desktop = new BannerSilenceStore(() => memoryStorage());
  const phone = new BannerSilenceStore(() => memoryStorage());
  desktop.connect(shared.backend);
  phone.connect(shared.backend);
  render(
    <>
      <BannerSilenceProvider value={desktop}><Probe id="desktop" /></BannerSilenceProvider>
      <BannerSilenceProvider value={phone}><Probe id="phone" /></BannerSilenceProvider>
    </>,
  );
  return { shared, desktop, phone };
}

const text = (id: string) => screen.getByTestId(id).textContent;

describe("silence shared through the plugin backend", () => {
  it("silence on one client hides the banner on the other; unsilence propagates", async () => {
    const { shared, desktop, phone } = twoClients();
    expect(text("desktop")).toBe("shown");
    expect(text("phone")).toBe("shown");

    await act(async () => {
      desktop.silence("recording-paused", "until-change", SIG);
      await desktop.sync();
    });
    expect(shared.record()["recording-paused"]?.silence?.signature).toBe(SIG);
    expect(text("desktop")).toBe("silenced");
    expect(text("phone")).toBe("shown"); // not yet read

    await act(async () => { await phone.sync(); }); // focus / interval / reconnect
    expect(text("phone")).toBe("silenced");

    await act(async () => {
      phone.unsilence("recording-paused");
      await phone.sync();
      await desktop.sync();
    });
    expect(shared.record()["recording-paused"]?.silence).toBeNull();
    expect(text("phone")).toBe("shown");
    expect(text("desktop")).toBe("shown");
  });

  it("backend down: silence still works locally and syncs when it is back", async () => {
    const { shared, desktop, phone } = twoClients();
    shared.setUp(false);
    await act(async () => {
      desktop.silence("recording-paused", "today", SIG);
      await desktop.sync();
    });
    expect(text("desktop")).toBe("silenced");
    expect(shared.record()).toEqual({});

    shared.setUp(true);
    await act(async () => {
      await desktop.sync(); // the unsent change goes out now
      await phone.sync();
    });
    expect(shared.record()["recording-paused"]?.silence?.mode).toBe("today");
    expect(text("phone")).toBe("silenced");
  });

  it("an unsent change survives a restart of the client and is pushed later", async () => {
    const shared = fakeBackend();
    shared.setUp(false);
    const storage = memoryStorage();
    const first = new BannerSilenceStore(() => storage);
    first.connect(shared.backend);
    first.silence("recording-paused", "until-change", SIG);
    await first.sync();
    expect(shared.record()).toEqual({});

    shared.setUp(true);
    const relaunched = new BannerSilenceStore(() => storage);
    relaunched.connect(shared.backend);
    await relaunched.sync();
    expect(shared.record()["recording-paused"]?.silence?.signature).toBe(SIG);
  });

  it("on a conflict the most recent write wins, per kind", async () => {
    const { shared, desktop, phone } = twoClients();
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    shared.setUp(false);
    desktop.silence("recording-paused", "until-change", SIG); // older
    desktop.silence("live-queue", "until-change", "degraded|");
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    phone.silence("recording-paused", "hour", SIG); // newer
    shared.setUp(true);
    await act(async () => {
      await phone.sync();
      await desktop.sync();
      await phone.sync();
    });
    vi.restoreAllMocks();
    expect(shared.record()["recording-paused"]?.silence?.mode).toBe("hour");
    expect(shared.record()["live-queue"]?.silence?.signature).toBe("degraded|");
    expect(desktop.read()["recording-paused"]?.mode).toBe(phone.read()["recording-paused"]?.mode);
  });

  it("clock skew: a client whose clock is behind still unsilences cleanly, and it propagates", async () => {
    const { shared, desktop, phone } = twoClients();
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(3_000); // desktop's clock runs ahead
    await act(async () => {
      desktop.silence("recording-paused", "until-change", SIG);
      await desktop.sync();
      await phone.sync();
    });
    expect(text("phone")).toBe("silenced");

    clock.mockReturnValue(1_500); // the phone's clock is behind the synced updatedAt
    await act(async () => {
      phone.unsilence("recording-paused");
      await phone.sync();
    });
    expect(shared.record()["recording-paused"]?.silence).toBeNull();
    expect(shared.record()["recording-paused"]!.updatedAt).toBeGreaterThan(3_000);
    expect(text("phone")).toBe("shown"); // did not snap back after the merge
    await act(async () => { await desktop.sync(); });
    expect(text("desktop")).toBe("shown");
    clock.mockRestore();
  });

  it("clock skew: an \"until it changes\" clear on the lagging client wins and propagates", async () => {
    const { shared, desktop, phone } = twoClients();
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(3_000);
    await act(async () => {
      desktop.silence("recording-paused", "until-change", SIG);
      await desktop.sync();
      await phone.sync();
    });
    clock.mockReturnValue(1_500);
    await act(async () => {
      // The phone's chat saw recording recover (the condition cleared).
      phone.noteStateChange("recording-paused", SIG, null);
      await phone.sync();
      await phone.sync();
      await desktop.sync();
    });
    expect(shared.record()["recording-paused"]?.silence).toBeNull();
    expect(text("phone")).toBe("shown");
    expect(text("desktop")).toBe("shown");
    clock.mockRestore();
  });

  it("expiries still apply to a silence that arrived from the other client", async () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 17, 10, 0, 0) });
    const { desktop, phone } = twoClients();
    await act(async () => {
      desktop.silence("recording-paused", "hour", SIG);
      await desktop.sync();
      await phone.sync();
    });
    expect(text("phone")).toBe("silenced");
    act(() => vi.advanceTimersByTime(59 * 60 * 1000));
    expect(text("phone")).toBe("silenced");
    act(() => vi.advanceTimersByTime(2 * 60 * 1000));
    expect(text("phone")).toBe("shown");
    expect(text("desktop")).toBe("shown");
  });
});
