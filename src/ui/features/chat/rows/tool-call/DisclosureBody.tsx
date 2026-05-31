import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

const DISCLOSURE_ANIMATION_MS = 160;

export function DisclosureBody({
  children,
  open,
}: {
  children: ReactNode;
  open: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(open);
  const [height, setHeight] = useState(open ? "auto" : "0px");

  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }

    const node = bodyRef.current;
    if (!node) {
      setMounted(false);
      return;
    }

    setHeight(`${node.getBoundingClientRect().height}px`);
    let secondFrame = 0;
    let timer = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        setHeight("0px");
        timer = window.setTimeout(() => {
          setMounted(false);
        }, DISCLOSURE_ANIMATION_MS);
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
      window.clearTimeout(timer);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!mounted || !open) return;

    const node = bodyRef.current;
    if (!node) return;

    setHeight("0px");
    let secondFrame = 0;
    let timer = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      secondFrame = window.requestAnimationFrame(() => {
        setHeight(`${node.scrollHeight}px`);
        timer = window.setTimeout(() => {
          setHeight("auto");
        }, DISCLOSURE_ANIMATION_MS);
      });
    });

    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.cancelAnimationFrame(secondFrame);
      window.clearTimeout(timer);
    };
  }, [mounted, open]);

  if (!mounted) return null;

  return (
    <div
      aria-hidden={!open}
      className="min-w-0 overflow-hidden transition-[height,opacity] duration-150 ease-[cubic-bezier(0.2,0,0,1)]"
      style={{ height, opacity: open ? 1 : 0 }}
    >
      <div ref={bodyRef} className="min-w-0">
        {children}
      </div>
    </div>
  );
}
