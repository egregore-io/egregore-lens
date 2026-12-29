import { Plus } from "lucide-react";
import type { SlideModel } from "./types";

export type SlideFilmstripProps = {
  slides: readonly SlideModel[];
  activeSlideIndex: number;
  open: boolean;
  loading: boolean;
  unavailable: boolean;
  editable: boolean;
  busy: boolean;
  liveTitleOverride: string | null;
  onSelectSlide: (index: number) => void;
  onAddSlide: () => void;
  onMoveSlideUp: (slideNumber: number) => void;
  onMoveSlideDown: (slideNumber: number) => void;
  onDuplicateSlide: (slideNumber: number) => void;
  onDeleteSlide: (slideNumber: number) => void;
};

export function SlideFilmstrip({
  slides,
  activeSlideIndex,
  open,
  loading,
  unavailable,
  editable,
  busy,
  liveTitleOverride,
  onSelectSlide,
  onAddSlide,
  onMoveSlideUp,
  onMoveSlideDown,
  onDuplicateSlide,
  onDeleteSlide,
}: SlideFilmstripProps) {
  return (
    <aside
      className={open ? "sl-filmstrip" : "sl-filmstrip is-collapsed"}
      aria-label="Slide filmstrip"
      aria-hidden={!open}
      data-testid="slides-filmstrip"
    >
      <div className="sl-film-head">
        <span className="sl-film-title" data-testid="slides-filmstrip-count">
          {loading ? "Slides · …" : unavailable ? "Slides" : `Slides · ${slides.length}`}
        </span>
        {editable ? (
          <button
            type="button"
            className="sl-film-add"
            title="Add slide"
            aria-label="Add slide"
            disabled={busy}
            onClick={onAddSlide}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      <div className="sl-film-list">
        {loading
          ? [1, 2, 3].map((num) => (
              <div className="sl-thumb-row" key={num} aria-hidden="true">
                <span className="sl-thumb-num">{num}</span>
                <div className="sl-thumb-card">
                  <span className="sl-skel-box sl-skel-h-sm sl-skel-w-45" />
                  <span className="sl-skel-box sl-skel-h-md sl-skel-w-82" />
                  <span className="sl-skel-box sl-skel-h-sm sl-skel-w-60" />
                </div>
              </div>
            ))
          : slides.map((slide, idx) => {
              const isActive = idx === activeSlideIndex;
              const slideNumber = slide.index || idx + 1;
              const displayTitle =
                isActive && liveTitleOverride !== null
                  ? liveTitleOverride
                  : slide.title || `Slide ${slideNumber}`;
              const layoutLabel = slide.layout || `Slide ${slideNumber}`;

              return (
                <div
                  key={`${slideNumber}-${idx}`}
                  className={isActive ? "sl-thumb-row is-active" : "sl-thumb-row"}
                  data-slide-idx={idx}
                >
                  <span className="sl-thumb-num">{idx + 1}</span>
                  <button
                    type="button"
                    className="sl-thumb-card"
                    aria-label={`Slide ${idx + 1}: ${displayTitle}`}
                    aria-current={isActive ? "true" : undefined}
                    onClick={() => onSelectSlide(idx)}
                  >
                    <span className="sl-thumb-kicker">{layoutLabel}</span>
                    <span className="sl-thumb-heading">{displayTitle}</span>
                    <span className="sl-thumb-bars" aria-hidden="true">
                      <i className="sl-thumb-bar is-accent" />
                      <i className="sl-thumb-bar" />
                    </span>
                  </button>

                  {editable && isActive ? (
                    <div className="sl-thumb-ops" role="group" aria-label={`Slide ${idx + 1} actions`}>
                      <button
                        type="button"
                        className="sl-thumb-op"
                        title="Move slide up"
                        aria-label="Move slide up"
                        disabled={busy || idx === 0}
                        onClick={() => onMoveSlideUp(slideNumber)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="sl-thumb-op"
                        title="Move slide down"
                        aria-label="Move slide down"
                        disabled={busy || idx >= slides.length - 1}
                        onClick={() => onMoveSlideDown(slideNumber)}
                      >
                        ↓
                      </button>
                      <button
                        type="button"
                        className="sl-thumb-op"
                        title="Duplicate slide"
                        aria-label="Duplicate slide"
                        disabled={busy}
                        onClick={() => onDuplicateSlide(slideNumber)}
                      >
                        ⧉
                      </button>
                      <button
                        type="button"
                        className="sl-thumb-op is-del"
                        title="Delete slide"
                        aria-label="Delete slide"
                        disabled={busy || slides.length <= 1}
                        onClick={() => onDeleteSlide(slideNumber)}
                      >
                        ×
                      </button>
                    </div>
                  ) : null}
                </div>
              );
            })}
      </div>
    </aside>
  );
}
