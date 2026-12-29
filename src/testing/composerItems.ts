// The items of the composer come from the chat itself, which Lens always loads. A test that mounts a
// whole chat imports this file, so that its composer has them too.
import { beforeEach } from "vitest";
import { getRegisteredExtension, registerBundledExtension } from "@/stores/extensions/extensionHost";
import { CHAT_EXTENSION_META, registerComposerItems } from "@/ui/features/chat/composer/composerItems";

beforeEach(() => {
  if (!getRegisteredExtension(CHAT_EXTENSION_META.id)) registerBundledExtension(CHAT_EXTENSION_META, registerComposerItems);
});
