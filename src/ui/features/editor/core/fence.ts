export type CallbackKind =
  | "onChange"
  | "onSaveRequest"
  | "onMenuAction"
  | "onKeyCommand"
  | "onMarkAction"
  | "hostItem"
  | "onVimWrite"
  | "contributeContextItems";

export type ReportCallbackError = (
  label: string,
  kind: CallbackKind | "listener",
  error: unknown,
) => void;

export type FenceResult<R> =
  | Readonly<{ outcome: "called"; value: R }>
  | Readonly<{ outcome: "skipped" }>
  | Readonly<{ outcome: "threw" }>;

export type FenceToken = Readonly<{
  generation: number;
  isCurrent(): boolean;
}>;

export type GenerationFence = Readonly<{
  current(): number;
  advance(): number;
  isDisposed(): boolean;
  dispose(): void;
  capture(): FenceToken;
  isCurrent(generation: number): boolean;
  guard<A extends unknown[], R>(
    tokenOrGeneration: FenceToken | number,
    fn: ((...args: A) => R) | undefined,
    ...args: A
  ): FenceResult<R>;
}>;

/** Monotonic generation and disposal fence for async/late callbacks (edit, view, or disposal). */
export function createFence(): GenerationFence {
  let generation = 0;
  let disposed = false;

  const isCurrent = (g: number): boolean => !disposed && g === generation;

  const capture = (): FenceToken => {
    const captured = generation;
    return Object.freeze({
      generation: captured,
      isCurrent: () => isCurrent(captured),
    });
  };

  const advance = (): number => {
    if (disposed) return generation;
    generation += 1;
    return generation;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    generation += 1;
  };

  const guard = <A extends unknown[], R>(
    tokenOrGeneration: FenceToken | number,
    fn: ((...args: A) => R) | undefined,
    ...args: A
  ): FenceResult<R> => {
    const valid =
      typeof tokenOrGeneration === "number"
        ? isCurrent(tokenOrGeneration)
        : tokenOrGeneration.isCurrent();
    if (!valid || !fn) return { outcome: "skipped" };
    try {
      return { outcome: "called", value: fn(...args) };
    } catch {
      return { outcome: "threw" };
    }
  };

  return Object.freeze({
    current: () => generation,
    advance,
    isDisposed: () => disposed,
    dispose,
    capture,
    isCurrent,
    guard,
  });
}

export type CallbackFence = <A extends unknown[], R>(
  kind: CallbackKind,
  isCurrent: () => boolean,
  fn: ((...args: A) => R) | undefined,
  ...args: A
) => FenceResult<R>;

/** L11 fenced callback helper: checks currency, isolates throws, reports once per kind. */
export function createCallbackFence(
  label: string,
  report: ReportCallbackError,
): CallbackFence {
  const reportedKinds = new Set<CallbackKind>();

  return <A extends unknown[], R>(
    kind: CallbackKind,
    isCurrent: () => boolean,
    fn: ((...args: A) => R) | undefined,
    ...args: A
  ): FenceResult<R> => {
    if (!fn || !isCurrent()) {
      return { outcome: "skipped" };
    }
    try {
      const value = fn(...args);
      return { outcome: "called", value };
    } catch (error) {
      if (!reportedKinds.has(kind)) {
        reportedKinds.add(kind);
        try {
          report(label, kind, error);
        } catch {
          // A throwing reporter is swallowed per L11.
        }
      }
      return { outcome: "threw" };
    }
  };
}
