import type { RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "@/ui/extensions/host";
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
