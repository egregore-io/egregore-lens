import { useEffect, useRef, useState } from "react";
import { Button } from "@/ui/design/primitives";

const SAVED_SIG_STORAGE_KEY = "lens.pdf.savedVisualSignature.v1";

export interface SavedVisualSignature {
  pngDataUrl: string;
  label: string;
}

function loadSavedSignature(): SavedVisualSignature | null {
  try {
    const raw = localStorage.getItem(SAVED_SIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedVisualSignature>;
    if (typeof parsed.pngDataUrl === "string" && parsed.pngDataUrl.startsWith("data:image/png")) {
      return { pngDataUrl: parsed.pngDataUrl, label: parsed.label || "Visual Signature" };
    }
  } catch {
    // Ignore storage errors in restricted contexts.
  }
  return null;
}

function persistSavedSignature(sig: SavedVisualSignature | null): void {
  try {
    if (!sig) localStorage.removeItem(SAVED_SIG_STORAGE_KEY);
    else localStorage.setItem(SAVED_SIG_STORAGE_KEY, JSON.stringify(sig));
  } catch {
    // Ignore storage errors.
  }
}

function renderTypedSignaturePng(text: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = 480;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  /* lens-style-allow: crisp signature ink rendered onto offscreen PNG canvas */
  ctx.fillStyle = "#142654";
  ctx.font = 'italic 54px Georgia, "Times New Roman", serif';
  ctx.textBaseline = "middle";
  ctx.fillText(text.trim(), 16, 68, canvas.width - 32);
  return canvas.toDataURL("image/png");
}

export function PdfSignDrawer({
  activePageNumber,
  hasSignatureOnActivePage,
  disabled = false,
  onPlaceSignature,
  onClearPageSignatures,
  onClose,
}: {
  activePageNumber: number;
  hasSignatureOnActivePage: boolean;
  disabled?: boolean;
  onPlaceSignature: (sig: SavedVisualSignature) => void;
  onClearPageSignatures: () => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<"draw" | "type">("draw");
  const [typedName, setTypedName] = useState("");
  const [saved, setSaved] = useState<SavedVisualSignature | null>(() => loadSavedSignature());
  const [hasStroke, setHasStroke] = useState(false);
  const padRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);

  useEffect(() => {
    const canvas = padRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = 2.5;
    /* lens-style-allow: ink stroke color on white signature drawing pad */
    ctx.strokeStyle = "#142654";
  }, [tab]);

  const pointOf = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = padRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / Math.max(1, rect.width)) * canvas.width,
      y: ((event.clientY - rect.top) / Math.max(1, rect.height)) * canvas.height,
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (disabled) return;
    const canvas = padRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    canvas.setPointerCapture(event.pointerId);
    drawingRef.current = true;
    const pt = pointOf(event);
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const ctx = padRef.current?.getContext("2d");
    if (!ctx) return;
    const pt = pointOf(event);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
    setHasStroke(true);
  };

  const handlePointerUp = () => {
    drawingRef.current = false;
  };

  const clearPad = () => {
    const canvas = padRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    setHasStroke(false);
  };

  const buildCurrentSignature = (): SavedVisualSignature | null => {
    if (tab === "type") {
      const clean = typedName.trim();
      if (!clean) return null;
      const png = renderTypedSignaturePng(clean);
      return png ? { pngDataUrl: png, label: clean } : null;
    }
    if (hasStroke && padRef.current) {
      return { pngDataUrl: padRef.current.toDataURL("image/png"), label: "Drawn signature" };
    }
    return saved;
  };

  const handlePlace = () => {
    if (disabled) return;
    const sig = buildCurrentSignature();
    if (!sig) return;
    persistSavedSignature(sig);
    setSaved(sig);
    onPlaceSignature(sig);
  };

  return (
    <div
      className="pdf-sign-drawer"
      role="region"
      aria-label="Visual signature drawer"
      onKeyDown={(event) => {
        if (disabled || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="pdf-sign-row">
        <div className="pdf-tb-grp">
          <strong>Sign</strong>
          <span className="pdf-tag">Visual stamp only (non-X.509)</span>
          <button
            type="button"
            className="pdf-tb-btn"
            aria-pressed={tab === "draw"}
            onClick={() => setTab("draw")}
          >
            Draw
          </button>
          <button
            type="button"
            className="pdf-tb-btn"
            aria-pressed={tab === "type"}
            onClick={() => setTab("type")}
          >
            Type
          </button>
        </div>
        <div className="pdf-subbar-actions">
          {hasSignatureOnActivePage ? (
            <Button size="xs" variant="ghost" disabled={disabled} onClick={onClearPageSignatures}>
              Clear Page {activePageNumber} stamp
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="primary"
            disabled={disabled || (tab === "type" ? !typedName.trim() : !hasStroke && !saved)}
            onClick={handlePlace}
          >
            Place on Page {activePageNumber}
          </Button>
          <Button size="xs" variant="ghost" disabled={disabled} onClick={onClose}>
            Done
          </Button>
        </div>
      </div>

      <div className="pdf-sign-canvas-wrap">
        {tab === "draw" ? (
          <>
            <canvas
              ref={padRef}
              className="pdf-sign-pad"
              width={480}
              height={128}
              aria-label="Draw visual signature"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={handlePointerUp}
            />
            <Button size="xs" variant="ghost" disabled={disabled} onClick={clearPad}>
              Clear pad
            </Button>
            {saved && !hasStroke ? (
              <span className="pdf-tag">Saved signature ready ({saved.label})</span>
            ) : null}
          </>
        ) : (
          <input
            type="text"
            className="pdf-sign-type-input"
            disabled={disabled}
            value={typedName}
            onChange={(e) => setTypedName(e.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter" && typedName.trim()) {
                event.preventDefault();
                handlePlace();
              }
            }}
            placeholder="Type your signature…"
            aria-label="Typed visual signature"
          />
        )}
      </div>
    </div>
  );
}
