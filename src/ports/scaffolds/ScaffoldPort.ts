import type { ScaffoldPanelData } from "@/lib/types";
import type { SurfaceAssociation } from "@/ui/workbench/protocol";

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
  preferredScaffoldKey?: string;
};

export type ScaffoldPort = {
  readonly scaffolds: ScaffoldPanelData[];

  getScaffold(name: string): ScaffoldPanelData | null;
  invoke(input: ScaffoldInvocation): Promise<unknown>;
};
