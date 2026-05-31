import type { ScaffoldPanelData } from "@/lib/types";

export type ScaffoldInvocation = {
  operation: string;
  params?: Record<string, unknown>;
  scaffoldType: string;
};

export type ScaffoldPort = {
  readonly scaffolds: ScaffoldPanelData[];

  getScaffold(name: string): ScaffoldPanelData | null;
  invoke(input: ScaffoldInvocation): Promise<unknown>;
};
