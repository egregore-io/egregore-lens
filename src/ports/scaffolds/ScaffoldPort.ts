import type { ScaffoldPanelData } from "@/lib/types";
import type { SurfaceAssociation } from "@/ui/workbench/protocol";
import type {
  ContextScopeBinding,
  ContextScopeSnapshot,
} from "@/ui/workbench/protocol/contextScopeBinding";

export type ScaffoldAssociation = Extract<
  SurfaceAssociation,
  { type: "scaffold" }
>;

export type ScaffoldInvocation = {
  operation: string;
  params?: Record<string, unknown>;
  scaffoldType: string;
};

export type ScaffoldPortBinding = {
  associations?: readonly ScaffoldAssociation[] | null;
  contextScopeBinding?: ContextScopeBinding;
  contextScopeSnapshot?: ContextScopeSnapshot;
  preferredScaffoldKey?: string;
};

export type ScaffoldPort = {
  readonly scaffolds: ScaffoldPanelData[];

  getScaffold(name: string): ScaffoldPanelData | null;
  invoke(input: ScaffoldInvocation): Promise<unknown>;
};
