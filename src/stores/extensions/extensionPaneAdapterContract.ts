import type {
  ExtensionSurfaceContribution,
  RegisteredExtension,
} from "@/ports";
import type {
  PaneContribution,
  SurfaceInstance,
} from "@/ui/workbench/protocol";

export type ExtensionSurfaceFieldDestination =
  | "pane-contribution"
  | "surface-instance"
  | "render-prop"
  | "open-input-only"
  | "launcher-only"
  | "not-pane-relevant";

export type ExtensionSurfaceFieldPolicy = {
  destination: ExtensionSurfaceFieldDestination;
  required: boolean;
};

export type ExtensionPaneAdapterContract = {
  contributionId: string;
  source: {
    extensionId: RegisteredExtension["id"];
    surfaceId: ExtensionSurfaceContribution["id"];
    surface: ExtensionSurfaceContribution;
  };
  paneContribution: PaneContribution;
  fallbackSurface: SurfaceInstance;
  fieldPolicy: {
    [K in keyof ExtensionSurfaceContribution]: ExtensionSurfaceFieldPolicy;
  };
};

export const EXTENSION_PANE_ADAPTER_FIELD_POLICY = {
  id: { destination: "surface-instance", required: true },
  label: { destination: "pane-contribution", required: true },
  description: { destination: "launcher-only", required: true },
  HeaderControls: { destination: "pane-contribution", required: false },
  headerInPage: { destination: "pane-contribution", required: false },
  TabSign: { destination: "pane-contribution", required: false },
  HeaderRightControls: { destination: "pane-contribution", required: false },
  // C36: the descriptor declaration and factory feed the synthesized
  // HeaderControls title seat (docs/contracts/surface-header-descriptor.md).
  header: { destination: "pane-contribution", required: false },
  headerFactory: { destination: "pane-contribution", required: false },
  listed: { destination: "launcher-only", required: false },
  preferredChrome: { destination: "open-input-only", required: true },
  preferredSlot: { destination: "open-input-only", required: true },
  // The rail reads the active surface's registered intent, including after restore.
  railBehavior: { destination: "not-pane-relevant", required: false },
  regionClaim: { destination: "open-input-only", required: false },
  companionOf: { destination: "open-input-only", required: false },
  cardinality: { destination: "pane-contribution", required: false },
  instanceState: { destination: "pane-contribution", required: false },
  restorableParams: { destination: "launcher-only", required: false },
  headerInset: { destination: "pane-contribution", required: false },
  presentation: { destination: "open-input-only", required: false },
  wholeScreen: { destination: "not-pane-relevant", required: false },
  Render: { destination: "render-prop", required: true },
} satisfies Record<
  keyof ExtensionSurfaceContribution,
  ExtensionSurfaceFieldPolicy
>;
