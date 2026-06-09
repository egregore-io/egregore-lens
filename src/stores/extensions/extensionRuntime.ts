import { getLensRuntime, type LensRuntimeContract } from "@/runtime";

type AgentsRuntime = LensRuntimeContract["agents"];
type ChatRuntime = LensRuntimeContract["chat"];
type EventsRuntime = LensRuntimeContract["events"];
type ProfilesRuntime = LensRuntimeContract["profiles"];
type ProjectsRuntime = LensRuntimeContract["projects"];

export const getActiveProfile: ProfilesRuntime["getActive"] = (...args) =>
  getLensRuntime().profiles.getActive(...args);
export const getMessages: ChatRuntime["getMessages"] = (...args) =>
  getLensRuntime().chat.getMessages(...args);
export const listProjects: ProjectsRuntime["list"] = (...args) =>
  getLensRuntime().projects.list(...args);
export const onTurnComplete: EventsRuntime["onTurnComplete"] = (...args) =>
  getLensRuntime().events.onTurnComplete(...args);
export const saveAgent: AgentsRuntime["save"] = (...args) =>
  getLensRuntime().agents.save(...args);
export const saveProfileBundle: ProfilesRuntime["saveBundle"] = (...args) =>
  getLensRuntime().profiles.saveBundle(...args);
export const sendMessage: ChatRuntime["sendMessage"] = (...args) =>
  getLensRuntime().chat.sendMessage(...args);
export const startAgentTestRun: AgentsRuntime["startTestRun"] = (...args) =>
  getLensRuntime().agents.startTestRun(...args);

export type { RestoredMessage, TurnCompletePayload } from "@/runtime/types/chat";
export type { ProjectMeta } from "@/runtime/types/projects";
