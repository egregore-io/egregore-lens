import type {
  LensPluginsRuntime,
  PluginInteropWireCommandId,
} from "../LensRuntimeContract";
import { invokeBackend } from "../transports/nativeBackend";

const INTEROP_WIRE_PREFIX = "plugins.interop_";

export const pluginInteropRuntime: LensPluginsRuntime = {
  invokeInterop(
    command: PluginInteropWireCommandId,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!command.startsWith(INTEROP_WIRE_PREFIX)) {
      throw new Error(
        `Plugin interop command must start with "${INTEROP_WIRE_PREFIX}": ${command}`,
      );
    }
    return invokeBackend<unknown>(command, args);
  },
};
