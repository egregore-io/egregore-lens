import type { ReactNode } from "react";

/**
 * The Projects dashboard's console panel ("Needs attention", "Fleet",
 * "Activity", "Needs you"): one bordered section with a mono, all-caps
 * heading and a faint meta line. `headingId` names the section by its
 * heading; `adornment` sits between the heading and the meta (count chips).
 */
export function HomeConsolePanel({
  children,
  title,
  meta,
  tone = "default",
  headingId,
  adornment,
  scene,
}: {
  children: ReactNode;
  title: string;
  meta?: string;
  tone?: "default" | "warning";
  headingId?: string;
  adornment?: ReactNode;
  /** A picture behind the heading. */
  scene?: ReactNode;
}) {
  return (
    <section
      className="lens-projects-home-panel"
      data-tone={tone}
      aria-labelledby={headingId}
    >
      <header>
        {scene}
        <h2 id={headingId}>{title}</h2>
        {adornment}
        {meta && <span>{meta}</span>}
      </header>
      {children}
    </section>
  );
}
