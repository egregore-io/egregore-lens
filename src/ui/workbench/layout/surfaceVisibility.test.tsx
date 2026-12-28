// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { memo, Profiler, useState, useSyncExternalStore, type ProfilerOnRenderCallback } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { SurfaceVisibilityProvider, useVisibleExternalStore } from "./surfaceVisibility";

type FakeStore = {
  value: { seq: number; unread: number; notice: string; text: string };
  listeners: Set<() => void>;
  subscribe(listener: () => void): () => void;
  getSnapshot(): { seq: number; unread: number; notice: string; text: string };
  emit(next: { seq: number; unread: number; notice: string; text: string }): void;
};

function createFakeStore(): FakeStore {
  const store: FakeStore = {
    value: { seq: 0, unread: 0, notice: "", text: "" },
    listeners: new Set(),
    subscribe(listener) {
      store.listeners.add(listener);
      return () => store.listeners.delete(listener);
    },
    getSnapshot() {
      return store.value;
    },
    emit(next) {
      store.value = next;
      for (const l of [...store.listeners]) l();
    },
  };
  return store;
}

describe("SurfaceVisibilityProvider and useVisibleExternalStore", () => {
  afterEach(() => {
    cleanup();
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
  });

  it("stops hidden warm tabs from rendering while 8 agents write and catches up once with latest state", () => {
    const store = createFakeStore();
    const baselineRenders: Record<string, number> = {};
    const visibleAwareRenders: Record<string, number> = {};

    const BaselinePane = memo(function BaselinePane({ id }: { id: string }) {
      const snap = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
      baselineRenders[id] = (baselineRenders[id] ?? 0) + 1;
      return <div data-testid={`base-${id}`}>{snap.text}|{snap.unread}|{snap.notice}</div>;
    });

    const AwarePane = memo(function AwarePane({ id }: { id: string }) {
      const snap = useVisibleExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
      visibleAwareRenders[id] = (visibleAwareRenders[id] ?? 0) + 1;
      return <div data-testid={`aware-${id}`}>{snap.text}|{snap.unread}|{snap.notice}</div>;
    });

    const tabs = ["t0", "t1", "t2", "t3", "t4", "t5"];
    function Harness({ active }: { active: string }) {
      const [draft, setDraft] = useState("");
      return (
        <div>
          <input
            aria-label="composer"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          {tabs.map((id) => (
            <SurfaceVisibilityProvider key={id} visible={id === active}>
              <BaselinePane id={id} />
              <AwarePane id={id} />
            </SurfaceVisibilityProvider>
          ))}
        </div>
      );
    }

    const baseKeypressMs: number[] = [];
    const onRender: ProfilerOnRenderCallback = (_id, _phase, actualDuration) => {
      baseKeypressMs.push(actualDuration);
    };

    const view = render(
      <Profiler id="bench" onRender={onRender}>
        <Harness active="t0" />
      </Profiler>,
    );

    // Reset counters after initial mount.
    for (const id of tabs) {
      baselineRenders[id] = 0;
      visibleAwareRenders[id] = 0;
    }

    // Simulate 8 agents writing 5 chunks each (40 store updates) while user types.
    const input = view.getByLabelText("composer");
    for (let step = 1; step <= 40; step += 1) {
      const agent = `a${step % 8}`;
      act(() => {
        store.emit({
          seq: step,
          unread: step,
          notice: `notice-${step}`,
          text: `${agent}-chunk-${step}`,
        });
      });
      if (step % 4 === 0) {
        act(() => {
          fireEvent.change(input, { target: { value: `draft-${step}` } });
        });
      }
    }

    const baseHiddenTotal = tabs.slice(1).reduce((s, id) => s + (baselineRenders[id] ?? 0), 0);
    const awareHiddenTotal = tabs.slice(1).reduce((s, id) => s + (visibleAwareRenders[id] ?? 0), 0);

    // Baseline renders ALL 5 hidden warm tabs on every single update (200 wasted renders).
    expect(baseHiddenTotal).toBe(200);
    // Visibility-aware renders ZERO times in all 5 hidden warm tabs.
    expect(awareHiddenTotal).toBe(0);
    // Visible active tab stays live.
    expect(visibleAwareRenders.t0).toBe(40);
    expect(view.getByTestId("aware-t0").textContent).toBe("a0-chunk-40|40|notice-40");

    // Switching to hidden tab t3 catches up ONCE with the exact newest state (zero lost data).
    act(() => {
      view.rerender(
        <Profiler id="bench" onRender={onRender}>
          <Harness active="t3" />
        </Profiler>,
      );
    });
    expect(view.getByTestId("aware-t3").textContent).toBe("a0-chunk-40|40|notice-40");
    // Wait: exact 1 render on visibility reveal (not 40 missed ones).
    expect(visibleAwareRenders.t3).toBeLessThanOrEqual(2);
    expect(baseKeypressMs.length).toBeGreaterThan(0);
  });

  it("stops rendering even the active tab when document.hidden is true and catches up once on reveal", () => {
    const store = createFakeStore();
    let renders = 0;

    function ActivePane() {
      const snap = useVisibleExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
      renders += 1;
      return <div data-testid="active">{snap.text}|{snap.unread}</div>;
    }

    const view = render(
      <SurfaceVisibilityProvider visible={true}>
        <ActivePane />
      </SurfaceVisibilityProvider>,
    );
    renders = 0;

    act(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    renders = 0;

    for (let i = 1; i <= 10; i += 1) {
      act(() => {
        store.emit({ seq: i, unread: i, notice: "", text: `hidden-${i}` });
      });
    }
    expect(renders).toBe(0);

    act(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(view.getByTestId("active").textContent).toBe("hidden-10|10");
    expect(renders).toBeLessThanOrEqual(2);
  });

  it("keeps a single store subscription across unchanged rerenders when transition is true", () => {
    let subscribeCalls = 0;
    const store = createFakeStore();
    const countedSubscribe = (listener: () => void) => {
      subscribeCalls += 1;
      return store.subscribe(listener);
    };

    function Child({ tick }: { tick: number }) {
      const snap = useVisibleExternalStore(
        countedSubscribe,
        store.getSnapshot,
        store.getSnapshot,
        { transition: true },
      );
      return <div data-testid="sub">{tick}:{snap.seq}</div>;
    }

    const view = render(
      <SurfaceVisibilityProvider visible={true}>
        <Child tick={0} />
      </SurfaceVisibilityProvider>,
    );
    for (let i = 1; i <= 10; i += 1) {
      view.rerender(
        <SurfaceVisibilityProvider visible={true}>
          <Child tick={i} />
        </SurfaceVisibilityProvider>,
      );
    }
    expect(subscribeCalls).toBe(1);
    expect(view.getByTestId("sub").textContent).toBe("10:0");
  });

  it("re-subscribes immediately when subscribe switches from store A to store B with transition=true", () => {
    const storeA = createFakeStore();
    const storeB = createFakeStore();

    function SelectorPane({ store, label }: { store: FakeStore; label: string }) {
      const snap = useVisibleExternalStore(
        store.subscribe,
        store.getSnapshot,
        store.getSnapshot,
        { transition: true },
      );
      return <div data-testid="sel">{label}:{snap.seq}</div>;
    }

    const view = render(
      <SurfaceVisibilityProvider visible={true}>
        <SelectorPane store={storeA} label="a" />
      </SurfaceVisibilityProvider>,
    );
    expect(view.getByTestId("sel").textContent).toBe("a:0");

    view.rerender(
      <SurfaceVisibilityProvider visible={true}>
        <SelectorPane store={storeB} label="b" />
      </SurfaceVisibilityProvider>,
    );
    expect(view.getByTestId("sel").textContent).toBe("b:0");

    act(() => {
      storeB.emit({ seq: 1, unread: 0, notice: "", text: "from-b" });
    });
    expect(view.getByTestId("sel").textContent).toBe("b:1");
  });
});
