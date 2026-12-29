import { useEffect, useState } from "react";
import type { LensGraphicsStatus } from "@/types/electron";
import { OneOf, RowButton, RowGroup, SettingLine } from "@/ui/design/patterns/settingRows";

export function GraphicsGroup() {
  const [status, setStatus] = useState<LensGraphicsStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const api = typeof window !== "undefined" ? window.lensElectron : undefined;
    if (!api?.graphicsGetStatus) return;
    let cancelled = false;
    void api
      .graphicsGetStatus()
      .then((next) => {
        if (!cancelled && next) setStatus(next);
      })
      .catch(() => {});
    const unsubscribe = api.onGraphicsStatus?.(() => {
      void api
        .graphicsGetStatus?.()
        .then((next) => {
          if (!cancelled && next) setStatus(next);
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  if (!status) {
    return null;
  }

  const showSelector = Boolean(status.supported && status.cards.length >= 2);
  const hasFallbackNotice = Boolean(status.fallbackNotice);
  if (!showSelector && !hasFallbackNotice) {
    return null;
  }

  const options = [
    { value: "auto", label: "Automatic" },
    ...status.cards.map((card) => ({ value: card.id, label: card.label })),
  ];

  const canSelfRestart = status.canSelfRestart !== false;
  const fallbackCardId = status.fallbackNotice?.cardId?.trim() || "";
  const fallbackCardAvailable = Boolean(
    fallbackCardId && status.cards.some((card) => card.id === fallbackCardId),
  );
  const showRestoreButton = Boolean(
    showSelector &&
      status.fallbackNotice &&
      fallbackCardAvailable &&
      !status.fallbackNotice.forThisStartOnly &&
      status.selectedCardId !== fallbackCardId,
  );
  const showRetryAutomaticButton = Boolean(
    showSelector &&
      status.fallbackNotice &&
      status.fallbackNotice.forThisStartOnly &&
      status.selectedCardId === "auto" &&
      !status.restartRequired,
  );
  const showRestoreBanner = showRestoreButton || showRetryAutomaticButton;

  const hint =
    status.fallbackNotice && !showRestoreBanner
      ? status.fallbackNotice.message
      : status.activeCardName && !status.softwareRendering
        ? `Lens draws on ${status.activeCardName} now.`
        : undefined;

  const handleSelect = (nextId: string) => {
    const api = window.lensElectron;
    if (!api?.graphicsSetCard) return;
    setSaving(true);
    setSaveError(null);
    void api
      .graphicsSetCard(nextId)
      .then((next) => {
        if (next) setStatus(next);
        if (!next || next.ok === false || next.error) {
          setSaveError("Could not save the graphics card choice.");
        }
      })
      .catch(() => {
        setSaveError("Could not save the graphics card choice.");
      })
      .finally(() => setSaving(false));
  };

  const handleRestart = () => {
    void window.lensElectron?.restartApp?.();
  };

  const handleClose = () => {
    void window.lensElectron?.quitApp?.();
  };

  return (
    <RowGroup title="Graphics" rowId="graphics">
      {showSelector ? (
        <SettingLine label="Graphics card" hint={hint} rowId="graphics-card" stacked>
          <OneOf
            label="Graphics card"
            value={status.selectedCardId}
            options={options}
            disabled={saving}
            testid="graphics-card-choice"
            onChange={handleSelect}
          />
        </SettingLine>
      ) : status.fallbackNotice ? (
        <SettingLine
          label="Graphics card"
          hint={status.fallbackNotice.message}
          rowId="graphics-card"
        >
          <span data-testid="graphics-fallback-notice" role="status">
            {status.activeCardName && !status.softwareRendering
              ? status.activeCardName
              : "Automatic"}
          </span>
        </SettingLine>
      ) : null}
      {showRestoreButton && status.fallbackNotice ? (
        <div className="lens-row-save" data-testid="graphics-fallback-restore">
          <p role="status">{status.fallbackNotice.message}</p>
          <RowButton
            kind="key"
            disabled={saving}
            data-testid="graphics-restore-card"
            onClick={() => handleSelect(fallbackCardId)}
          >
            {`Use ${status.fallbackNotice.cardName} again`}
          </RowButton>
        </div>
      ) : null}
      {showRetryAutomaticButton && status.fallbackNotice ? (
        <div className="lens-row-save" data-testid="graphics-fallback-restore">
          <p role="status">{status.fallbackNotice.message}</p>
          <RowButton
            kind="key"
            disabled={saving}
            data-testid="graphics-restore-card"
            onClick={canSelfRestart ? handleRestart : handleClose}
          >
            {canSelfRestart ? `Try ${status.fallbackNotice.cardName} again` : "Close Lens"}
          </RowButton>
        </div>
      ) : null}
      {status.vramLabel ? (
        <SettingLine label="Memory Lens uses there" rowId="graphics-memory">
          <span data-testid="graphics-memory-value">
            {status.vramLabel}
          </span>
        </SettingLine>
      ) : null}
      {saveError ? (
        <p className="lens-rows-after" data-tone="bad" role="alert" data-testid="graphics-save-error">
          {saveError}
        </p>
      ) : null}
      {status.restartRequired ? (
        <div className="lens-row-save" data-testid="graphics-restart-banner">
          <p role="status">
            {canSelfRestart ? "Used from the next start." : "Open it again to use the card."}
          </p>
          <RowButton
            kind="key"
            data-testid={canSelfRestart ? "graphics-restart-lens" : "graphics-close-lens"}
            onClick={canSelfRestart ? handleRestart : handleClose}
          >
            {canSelfRestart ? "Restart Lens" : "Close Lens"}
          </RowButton>
        </div>
      ) : null}
    </RowGroup>
  );
}
