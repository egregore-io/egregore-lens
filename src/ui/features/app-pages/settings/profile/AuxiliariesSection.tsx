import { Bot } from "lucide-react";
import { Unfolds } from "@/ui/design/motion/Unfolds";
import { ToggleRow } from "../controls";

export function AuxiliariesSection({
  contextPagerEnabled,
  disabled,
  onContextPagerChange,
  onPeerAuxiliariesChange,
  peerAuxiliariesEnabled,
}: {
  contextPagerEnabled: boolean;
  disabled?: boolean;
  onContextPagerChange: (enabled: boolean) => void;
  onPeerAuxiliariesChange: (enabled: boolean) => void;
  peerAuxiliariesEnabled: boolean;
}) {
  return (
    <section className="lens-settings-section">
      <div className="lens-settings-section-head">
        <h2 className="lens-settings-section-title">Auxiliaries</h2>
        <p className="lens-settings-section-hint">
          Egregore-native auxiliary runtimes with their own model surface,
          wake policy, and private scaffolds.
        </p>
      </div>
      <div className="lens-settings-divide">
        <ToggleRow
          label="Enable auxiliaries"
          hint="Allow this profile to mount auxiliary runtimes."
          checked={peerAuxiliariesEnabled}
          disabled={disabled}
          onChange={onPeerAuxiliariesChange}
        />
      </div>
      <Unfolds open={peerAuxiliariesEnabled}>
        <div className="lens-profile-aux-body">
          <div className="lens-profile-aux-inner">

            <div className="lens-profile-overseer-head">
              <div className="lens-profile-overseer-icon">
                <Bot className="lens-profile-overseer-icon-glyph" />
              </div>
              <div className="u-min-w-0 u-flex-1">
                <div className="lens-profile-overseer-title-row">
                  <h3 className="lens-settings-section-title">Context Pager</h3>
                  <span
                    className="lens-profile-overseer-badge"
                    data-enabled={contextPagerEnabled ? "true" : "false"}
                  >
                    {contextPagerEnabled ? "enabled" : "disabled"}
                  </span>
                </div>
                <p className="lens-profile-overseer-desc">
                  Pager lane that wakes on context pressure and injects compact
                  internal notes back into the worker transcript.
                </p>
              </div>
            </div>
            <div className="lens-settings-divide">
              <ToggleRow
                label="Enable Context Pager"
                hint="Mount the built-in pager lane for this profile."
                checked={contextPagerEnabled}
                disabled={disabled}
                onChange={onContextPagerChange}
              />
            </div>
          </div>
        </div>
      </Unfolds>
    </section>
  );
}
