export type SessionEventKind =
  | "session_created"
  | "user_message"
  | "response_segment"
  | "assistant_delta"
  | "assistant_message"
  | "tool_start"
  | "tool_output"
  | "tool_end"
  | "tool_error"
  | "tool_event"
  | "snapshot"
  | "runtime_state"
  | "pact_projection_updated"
  | "ui_state_patch"
  | "error";

export interface SessionEvent<TPayload = Record<string, unknown>> {
  id?: number;
  event_id: string;
  session_id: string;
  seq?: number;
  kind: SessionEventKind | string;
  timestamp_ms: number;
  turn_id?: string | null;
  cycle_id?: string | null;
  payload: TPayload;
}

export interface SessionUiState {
  session_id: string;
  version: number;
  updated_at_ms: number;
  active_surface?: string | null;
  maximized_surface?: string | null;
  layout: Record<string, unknown>;
  counters: Record<string, unknown>;
  selection: Record<string, unknown>;
  payload: Record<string, unknown>;
}

export interface SurfaceViewport {
  anchorRowId?: string | null;
  anchorSeq?: number | null;
  offsetPx?: number;
  stickToEnd?: boolean;
  before?: number;
  after?: number;
}

export interface SessionSurfaceState {
  session_id: string;
  surface: string;
  updated_at_ms: number;
  state: Record<string, unknown>;
  viewport: SurfaceViewport & Record<string, unknown>;
}

export interface SessionUiRow<TPayload = Record<string, unknown>> {
  row_id: string;
  session_id: string;
  surface: string;
  seq: number;
  kind: string;
  payload: TPayload;
  event_start_id?: number | null;
  event_end_id?: number | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface UiRowWindowRequest {
  surface: string;
  anchor_row_id?: string | null;
  anchor_seq?: number | null;
  stick_to_end?: boolean;
  before?: number;
  after?: number;
}

export interface SessionUiHydration {
  state?: SessionUiState | null;
  surfaces: Record<string, SessionSurfaceState>;
  rows: Record<string, SessionUiRow[]>;
}
