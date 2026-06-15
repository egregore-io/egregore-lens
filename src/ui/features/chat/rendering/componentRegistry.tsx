import type { FC } from "react";
import type { ComponentDTO } from "@/runtime/agui/types";

// The `type`-keyed component registry (chat-frontend Stage 2). A turn's structured
// components arrive as ComponentDTOs ({type, pact_id, content, attrs, children}) on
// `lens.component` CUSTOM events; we render each by its `type`. NOT an allowlist —
// an unknown `type` falls back to a raw render, so any DTO renders (styled or not).

export type DTOComponent = FC<{ dto: ComponentDTO }>;

function attr(dto: ComponentDTO, key: string): string {
  const value = dto.attrs?.[key];
  if (value == null) return "";
  return typeof value === "string" ? value : String(value);
}

const NotificationComponent: DTOComponent = ({ dto }) => (
  <div className="lens-chat-notification" data-level={attr(dto, "level") || "info"}>
    {dto.content}
  </div>
);

const SystemControlComponent: DTOComponent = ({ dto }) => (
  <div className="lens-chat-system-control">
    {attr(dto, "title") ? (
      <div className="lens-chat-system-control-title">{attr(dto, "title")}</div>
    ) : null}
    {dto.content ? <div className="lens-chat-system-control-body">{dto.content}</div> : null}
    {dto.children?.map((child) => (
      <RegistryComponent key={child.pact_id} dto={child} />
    ))}
  </div>
);

const RawFallback: DTOComponent = ({ dto }) => (
  <div className="lens-chat-dto-raw" data-dto-type={dto.type}>
    {dto.content ? (
      <span>{dto.content}</span>
    ) : (
      <pre>{JSON.stringify(dto.attrs ?? {}, null, 2)}</pre>
    )}
    {dto.children?.map((child) => (
      <RegistryComponent key={child.pact_id} dto={child} />
    ))}
  </div>
);

const REGISTRY: Record<string, DTOComponent> = {
  notification: NotificationComponent,
  system_control: SystemControlComponent,
};

// Register a renderer for a DTO `type` (used to rehome the xmlRenderers visual
// components onto DTO input as Stage 2 progresses).
export function registerComponent(type: string, component: DTOComponent): void {
  REGISTRY[type] = component;
}

export const RegistryComponent: DTOComponent = ({ dto }) => {
  const Component = REGISTRY[dto.type] ?? RawFallback;
  return <Component dto={dto} />;
};
