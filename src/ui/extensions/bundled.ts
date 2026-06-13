import type { RegisteredExtension } from "@/ports";
import { registerBundledExtension } from "@/ui/extensions/host";
import {
  ACTION_BOARD_EXTENSION_META,
  registerActionBoardExtension,
} from "./action-board/register";
import {
  PROJECTS_EXTENSION_META,
  registerProjectsExtension,
} from "./projects-dashboard/register";

export const bundledExtensions: RegisteredExtension[] = [
  registerBundledExtension(
    PROJECTS_EXTENSION_META,
    registerProjectsExtension,
  ),
  registerBundledExtension(
    ACTION_BOARD_EXTENSION_META,
    registerActionBoardExtension,
  ),
];
