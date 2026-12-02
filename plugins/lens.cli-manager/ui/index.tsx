import type { LensPlugin, PluginContext, SurfaceRenderProps } from "@lens/plugin";
import { CliManagerPage } from "@/ui/extensions/projects-dashboard/usage/CliProxyPage";
import { CliManagerRail } from "@/ui/extensions/projects-dashboard/usage/CliManagerRail";
import { RailUsageStrip } from "@/ui/extensions/projects-dashboard/usage/RailUsageStrip";
import { registerUsageQuickViewOverlay } from "@/ui/extensions/projects-dashboard/usage/UsageQuickViewOverlay";
import {
  cliManagerView,
  type ProxySection,
} from "@/ui/extensions/projects-dashboard/usage/usagePresentation";
import { useNavigation } from "@/ui/extensions/host";

function normalizeSection(raw: unknown): ProxySection {
  if (raw === "usage" || raw === "routing") return raw;
  return "accounts";
}

function SeatedCliManagerSurface({
  params,
  updateParams,
  inMain = true,
}: SurfaceRenderProps) {
  const navigation = useNavigation();
  const section = normalizeSection(params.section);
  const selectSection = (next: ProxySection) => {
    if (!inMain) {
      updateParams({ section: next });
      return;
    }
    navigation.to(cliManagerView(next));
  };
  return (
    <CliManagerPage
      section={section}
      onSection={selectSection}
      showInlineNav={!inMain}
    />
  );
}

const plugin: LensPlugin = {
  activate(ctx: PluginContext) {
    registerUsageQuickViewOverlay();
    ctx.surfaces.bind("cli-manager", SeatedCliManagerSurface);
    ctx.rail.bind("cli-manager-nav", CliManagerRail);
    ctx.rail.bind("cli-manager-usage-strip", RailUsageStrip);
    ctx.commands.bind("open-cli-manager", () => {
      ctx.nav.openSurface("cli-manager", { section: "accounts" });
    });
  },
};

export default plugin;
