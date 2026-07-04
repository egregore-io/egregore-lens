import type {
  BackendInvokeArgs,
  PluginBackendInvoke,
  PluginManifest,
} from "@lens/plugin";
import { pluginNamespace } from "@lens/plugin";
import {
  invokeBackend,
  type WireCommandId,
} from "@/runtime/transports/nativeBackend";

export const BACKEND_VERB_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type PluginFailureReporter = (action: string, error: unknown) => void;

export type PluginBackendInvokeInput = {
  manifest: Readonly<PluginManifest>;
  fail: PluginFailureReporter;
};

function invalidBackendVerbError(verb: string): Error {
  return new Error(
    `Invalid plugin backend method "${verb}". Use a bare backend method name like "threads".`,
  );
}

function derivePluginBackendWire(
  manifest: Readonly<PluginManifest>,
  verb: string,
): WireCommandId {
  return `${pluginNamespace(manifest.id)}.${verb}`;
}

export function createPluginBackendInvoke({
  manifest,
  fail,
}: PluginBackendInvokeInput): PluginBackendInvoke {
  return {
    async invoke<T = unknown>(
      verb: string,
      args: BackendInvokeArgs = {},
    ): Promise<T> {
      if (!BACKEND_VERB_PATTERN.test(verb)) {
        const error = invalidBackendVerbError(verb);
        fail("backend.invoke", error);
        throw error;
      }

      try {
        return await invokeBackend<T>(derivePluginBackendWire(manifest, verb), args);
      } catch (error) {
        fail(`backend.${verb}`, error);
        throw error;
      }
    },
  };
}
