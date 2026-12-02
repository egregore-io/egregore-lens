import type {
  LensPluginsRuntime,
  PendingPluginToolPermissionRequest,
  PluginInteropWireCommandId,
  ResolvePluginToolPermissionArgs,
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
  listPendingToolPermissions(): Promise<{
    requests: PendingPluginToolPermissionRequest[];
  }> {
    return invokeBackend<{ requests: PendingPluginToolPermissionRequest[] }>(
      "plugins.tools_pending_permissions",
      {},
    );
  },
  resolveToolPermission(
    args: ResolvePluginToolPermissionArgs,
  ): Promise<{ ok: boolean; resolution?: Record<string, unknown> }> {
    return invokeBackend<{ ok: boolean; resolution?: Record<string, unknown> }>(
      "plugins.tools_permission_resolve",
      {
        requestId: args.requestId,
        decision: args.decision,
        remember: args.remember ?? "once",
        ...(args.resolvedBy ? { resolvedBy: args.resolvedBy } : {}),
        ...(args.reason ? { reason: args.reason } : {}),
      },
    );
  },
};
