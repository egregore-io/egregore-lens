import { Gauge, Route, Users } from "lucide-react";
import { useUsage } from "@/ports/usage/UsagePort";
import { useNavigation } from "@/ui/extensions/host";
import type { RailRenderProps } from "@/plugin/context";
import {
  cliManagerView,
  countCliManagerAlerts,
  useUsageClock,
  type ProxySection,
} from "./usagePresentation";
import "./usage.css";

function normalizeCliSection(raw: unknown): ProxySection {
  if (raw === "usage" || raw === "routing") return raw;
  return "accounts";
}

/** Contextual left-rail navigation for the `lens.cli-manager` plugin (v27 B-154).
 *  Replaces the duplicate inner left column when CLI Manager is open in main. */
export function CliManagerRail({ params }: RailRenderProps) {
  const usage = useUsage();
  const now = useUsageClock();
  const navigation = useNavigation();
  const activeSection = normalizeCliSection(params?.section);
  const connectedCount = usage.accounts.filter((a) => a.connected).length;
  const alertCount = countCliManagerAlerts(usage, now);

  const items: Array<{
    id: ProxySection;
    label: string;
    Icon: typeof Users;
    badge?: string;
    badgeTone?: "warn" | "muted";
  }> = [
    {
      id: "accounts",
      label: "Accounts",
      Icon: Users,
      badge: String(connectedCount),
    },
    {
      id: "usage",
      label: "Allowance Windows",
      Icon: Gauge,
      ...(alertCount > 0
        ? { badge: `${alertCount} low`, badgeTone: "warn" as const }
        : {}),
    },
    {
      id: "routing",
      label: "Failover Routing",
      Icon: Route,
      badge: "Soon",
      badgeTone: "muted",
    },
  ];

  return (
    <nav className="lens-cli-manager-rail" aria-label="CLI Manager sections">
      <div className="lens-cli-manager-rail-label">CLI Manager</div>
      {items.map(({ id, label, Icon, badge, badgeTone }) => {
        const active = activeSection === id;
        return (
          <button
            key={id}
            type="button"
            className={`lens-cli-manager-rail-row${active ? " is-active" : ""}`}
            aria-current={active ? "page" : undefined}
            onClick={() => navigation.to(cliManagerView(id))}
          >
            <Icon size={14} aria-hidden="true" />
            <span className="lens-cli-manager-rail-txt">{label}</span>
            {badge !== undefined ? (
              <span
                className="lens-cli-manager-rail-cnt"
                data-tone={badgeTone}
              >
                {badge}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}
