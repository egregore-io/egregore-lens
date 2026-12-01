import { createContext, type PointerEvent as ReactPointerEvent } from "react";

export interface ReviewCardDragHandleProps {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  onLostPointerCapture: (event: ReactPointerEvent<HTMLElement>) => void;
}

export interface ReviewCardDragContextValue {
  draggable: boolean;
  dragging: boolean;
  handleProps: ReviewCardDragHandleProps;
}

export const ReviewCardDragContext =
  createContext<ReviewCardDragContextValue | null>(null);
