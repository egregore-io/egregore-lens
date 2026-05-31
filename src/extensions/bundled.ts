import type { RegisteredExtension } from "@/ports/ExtensionPort";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import {
  ACTION_BOARD_EXTENSION_META,
  registerActionBoardExtension,
} from "./action-board/register";

export const bundledExtensions: RegisteredExtension[] = [
  registerBundledExtension(
    ACTION_BOARD_EXTENSION_META,
    registerActionBoardExtension,
  ),
];
