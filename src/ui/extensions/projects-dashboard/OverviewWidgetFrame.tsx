import { useId, type ReactNode } from "react";
import { Chip, PanelSurface, SectionHeader, SectionHeaderCount } from "@/ui/design/patterns";
import type { ProjectOverviewWidgetId } from "./projectOverviewWidgets";

type WidgetCount = Readonly<{ text: string; name: string }>;

export function OverviewWidgetFrame({
  widgetId,
  title,
  count,
  adornment,
  controls,
  emptyMessage,
  children,
}: {
  widgetId: ProjectOverviewWidgetId;
  title: string;
  count?: WidgetCount;
  adornment?: ReactNode;
  controls?: ReactNode;
  emptyMessage?: string;
  children?: ReactNode;
}) {
  const headingId = useId();
  const markId = useId();
  const mark = count ?? (emptyMessage ? { text: "0", name: emptyMessage } : null);
  return (
    <PanelSurface variant="flush"
      role="region"
      className={`lens-projects-widget-frame${emptyMessage ? " lens-projects-widget-collapsed" : ""}`}
      data-widget={widgetId}
      aria-labelledby={headingId}
      aria-description={emptyMessage}
    >
      <SectionHeader as="header" className="lens-projects-widget-head" title={emptyMessage}>
        <SectionHeaderCount variant="widget"
          className="lens-projects-widget-heading"
          titleAs="h2"
          titleClassName="lens-projects-widget-title"
          title={<span id={headingId}>{title}</span>}
          count={mark && (
            <Chip
              className="lens-projects-widget-count"
              role="img"
              aria-label={emptyMessage ? undefined : mark.name}
              aria-labelledby={emptyMessage ? markId : undefined}
              title={emptyMessage}
            >
              {mark.text}
              {emptyMessage && <span className="lens-projects-visually-hidden" id={markId}>{mark.name}</span>}
            </Chip>
          )}
        >
          {adornment}
          {controls && <div className="lens-projects-widget-controls">{controls}</div>}
        </SectionHeaderCount>
      </SectionHeader>
      {!emptyMessage && <div className="lens-projects-widget-body">{children}</div>}
    </PanelSurface>
  );
}
