/** Scheduling only: the callback inspects original IDs, never dispatches input. */
export class SubmissionRecoveryLoop {
  wake(
    key: string,
    inspect: () => Promise<boolean>,
    exhausted?: () => void,
  ): void {
    const lane = this.lanes.get(key);
    if (!lane) {
      this.ensure(key, inspect, exhausted);
      return;
    }
    lane.inspect = inspect;
    lane.exhausted = exhausted;
    lane.generation += 1;
    lane.attempt = 0;
    if (lane.timer !== undefined) clearTimeout(lane.timer);
    lane.timer = undefined;
    this.schedule(key);
  }
  private readonly lanes = new Map<
    string,
    {
      inspect: () => Promise<boolean>;
      attempt: number;
      running: boolean;
      generation: number;
      exhausted?: () => void;
      timer?: ReturnType<typeof setTimeout>;
    }
  >();
  private disposed = false;
  private readonly delays = [0, 1000, 2000, 5000, 10_000, 30_000, 30_000];

  ensure(
    key: string,
    inspect: () => Promise<boolean>,
    exhausted?: () => void,
  ): void {
    if (this.disposed || this.lanes.has(key)) return;
    this.lanes.set(key, {
      inspect,
      exhausted,
      attempt: 0,
      generation: 0,
      running: false,
    });
    this.schedule(key);
  }

  private schedule(key: string): void {
    const lane = this.lanes.get(key);
    if (
      !lane ||
      this.disposed ||
      lane.running ||
      lane.timer !== undefined ||
      lane.attempt >= this.delays.length
    )
      return;
    lane.timer = setTimeout(async () => {
      lane.timer = undefined;
      if (this.disposed || this.lanes.get(key) !== lane) return;
      lane.running = true;
      const generation = lane.generation;
      lane.attempt += 1;
      let pending = true;
      try {
        pending = await lane.inspect();
      } catch {
        /* Read failure is not rejection. */
      }
      lane.running = false;
      if (this.disposed || this.lanes.get(key) !== lane) return;
      if (generation !== lane.generation) {
        this.schedule(key);
        return;
      }
      if (!pending) this.lanes.delete(key);
      else if (lane.attempt >= this.delays.length) lane.exhausted?.();
      else this.schedule(key);
    }, this.delays[lane.attempt]);
  }

  reconnect(): void {
    for (const [key, lane] of this.lanes) {
      lane.attempt = 0;
      lane.generation += 1;
      if (lane.timer !== undefined) clearTimeout(lane.timer);
      lane.timer = undefined;
      this.schedule(key);
    }
  }

  stop(key: string): void {
    const lane = this.lanes.get(key);
    if (!lane) return;
    if (lane.timer !== undefined) clearTimeout(lane.timer);
    this.lanes.delete(key);
  }

  dispose(): void {
    this.disposed = true;
    for (const lane of this.lanes.values())
      if (lane.timer !== undefined) clearTimeout(lane.timer);
    this.lanes.clear();
  }
}
