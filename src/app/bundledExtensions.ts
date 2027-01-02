import type { RegisteredExtension } from "@/ports";
import { registerManifestPlugins } from "@/plugin/registerManifestPlugins";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import {
  ACTION_BOARD_EXTENSION_META,
  registerActionBoardExtension,
} from "@/ui/extensions/action-board/register";
import { CHAT_EXTENSION_META, registerComposerItems } from "@/ui/features/chat/composer/composerItems";
import {
  PROJECTS_EXTENSION_META,
  registerProjectsExtension,
} from "@/ui/extensions/projects-dashboard/register";

export const bundledExtensions: RegisteredExtension[] = [
  registerBundledExtension(CHAT_EXTENSION_META, registerComposerItems),
  registerBundledExtension(
    PROJECTS_EXTENSION_META,
    registerProjectsExtension,
    { source: "legacy-builtin" },
  ),
  registerBundledExtension(
    ACTION_BOARD_EXTENSION_META,
    registerActionBoardExtension,
    { source: "legacy-builtin" },
  ),
];

// P1-7 — manifest-fed plugins (plugins/<id>/lens-plugin.json). The hand-wired
// list above migrates onto this path in wave 2 and then gets DELETED.
registerManifestPlugins();

if (typeof window !== "undefined" && window.lensElectron?.reviewedUI) {
  void import("@/plugin/runtime/reviewedWindows").then(module => module.followReviewedPlugins())
    .catch(error => console.error("Could not open the installed plugin list", error));
}
