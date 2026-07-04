import type { LensLogsRuntime } from "./LensRuntimeContract";
import {
  appendLogData,
  appendLogInteractions,
  appendLogRendererEvents,
} from "./implementations/tauriDomains";
import type {
  RuntimeLogAppendDataResult,
  RuntimeLogAppendInteractionsResult,
  RuntimeLogAppendRendererEventsResult,
  RuntimeLogDataEntry,
  RuntimeLogInteractionEntry,
  RuntimeLogRendererEvent,
} from "./types/logs";
import { hasBackendBridge } from "./transports/nativeBackend";

const runtimeLogPersistence: Pick<
  LensLogsRuntime,
  "appendData" | "appendInteractions" | "appendRendererEvents"
> = {
  appendData: appendLogData,
  appendInteractions: appendLogInteractions,
  appendRendererEvents: appendLogRendererEvents,
};

export function runtimeLogPersistenceAvailable(): boolean {
  return hasBackendBridge();
}

export function appendRuntimeLogData(
  entries: RuntimeLogDataEntry[],
): Promise<RuntimeLogAppendDataResult> {
  return runtimeLogPersistence.appendData({ entries });
}

export function appendRuntimeLogInteractions(
  entries: RuntimeLogInteractionEntry[],
): Promise<RuntimeLogAppendInteractionsResult> {
  return runtimeLogPersistence.appendInteractions({ entries });
}

export function appendRuntimeLogRendererEvents(
  entries: RuntimeLogRendererEvent[],
): Promise<RuntimeLogAppendRendererEventsResult> {
  return runtimeLogPersistence.appendRendererEvents({ entries });
}
