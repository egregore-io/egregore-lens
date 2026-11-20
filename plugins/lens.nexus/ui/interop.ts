import type { PluginContext } from "./plugin-api";

/** Public open is navigation only. A suggested label never identifies a lane. */
export function bindNexusChat(ctx: PluginContext): Promise<void> {
  return ctx.plugins.bind("lens.nexus.chat", 1, "open", async (args, context) => {
    context.signal.throwIfAborted();
    const suggestedName = args && typeof args === "object" && !Array.isArray(args)
      && typeof args.suggestedName === "string" ? args.suggestedName : undefined;
    ctx.nav.openSurface("nexus-context", suggestedName === undefined ? {} : { suggestedName }, { title: "Nexus" });
    return { status: "requested" };
  });
}
