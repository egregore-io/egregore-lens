import { LEGACY_BOARD_IMPORTS_TABLE, type Task } from "@/tasks/core/schema";

export const TICKETS_SUBJECT = "tickets";
export const TICKETS_SCHEMA_SUBJECT = "tickets.schema";
export const TICKETS_SCHEMA_MUTATION_ID = "tickets.schema.v1";

export const ticketTables = [
  {
    name: "project_tickets",
    columns: [
      { name: "task_id", type: "TEXT", notNull: true },
      { name: "ref_number", type: "INTEGER" },
      { name: "kind", type: "TEXT", notNull: true, default: "issue" },
      { name: "track_id", type: "TEXT" },
      { name: "repo", type: "TEXT" },
      { name: "acceptance_criteria", type: "TEXT", notNull: true, default: "" },
      { name: "reviewer", type: "TEXT" },
      { name: "origin_json", type: "TEXT" },
      { name: "metadata_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "created_at", type: "INTEGER", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
      { name: "revision", type: "INTEGER", notNull: true, default: 1 },
    ],
    unique: [["task_id"], ["ref_number"]],
  },
  {
    name: "ticket_links",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "source_task_id", type: "TEXT", notNull: true },
      { name: "target_task_id", type: "TEXT" },
      { name: "kind", type: "TEXT", notNull: true },
      { name: "to_type", type: "TEXT" },
      { name: "to_ref", type: "TEXT" },
      { name: "to_version", type: "TEXT" },
      { name: "state", type: "TEXT", notNull: true, default: "active" },
      { name: "metadata_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "created_by", type: "TEXT", notNull: true },
      { name: "created_at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"]],
  },
  {
    name: "ticket_reviews",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "task_id", type: "TEXT", notNull: true },
      { name: "round", type: "INTEGER", notNull: true, default: 1 },
      { name: "reviewer", type: "TEXT", notNull: true },
      { name: "verdict", type: "TEXT", notNull: true },
      { name: "summary", type: "TEXT", notNull: true, default: "" },
      { name: "created_at", type: "INTEGER", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"]],
  },
  {
    name: "project_tracks",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "project_id", type: "TEXT", notNull: true },
      { name: "ref_number", type: "INTEGER" },
      { name: "name", type: "TEXT", notNull: true },
      { name: "summary", type: "TEXT", notNull: true, default: "" },
      { name: "position", type: "INTEGER", notNull: true, default: 0 },
      { name: "state", type: "TEXT", notNull: true, default: "active" },
      { name: "created_at", type: "INTEGER", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"]],
  },
  {
    name: "ticket_ref_counters",
    columns: [
      { name: "name", type: "TEXT", notNull: true },
      { name: "value", type: "INTEGER", notNull: true, default: 0 },
    ],
    unique: [["name"]],
  },
  {
    name: "deleted_ticket_refs",
    columns: [
      { name: "task_id", type: "TEXT", notNull: true },
      { name: "ref_number", type: "INTEGER" },
      { name: "deleted_at", type: "INTEGER", notNull: true },
    ],
    unique: [["task_id"]],
  },
  {
    name: "project_decisions",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "project_id", type: "TEXT", notNull: true },
      { name: "ref_number", type: "INTEGER" },
      { name: "title", type: "TEXT", notNull: true },
      { name: "status", type: "TEXT", notNull: true, default: "proposed" },
      { name: "summary", type: "TEXT", notNull: true, default: "" },
      { name: "options_json", type: "TEXT", notNull: true, default: "[]" },
      { name: "rationale", type: "TEXT", notNull: true, default: "" },
      { name: "superseded_by", type: "TEXT" },
      { name: "created_at", type: "INTEGER", notNull: true },
      { name: "updated_at", type: "INTEGER", notNull: true },
    ],
    unique: [["id"]],
  },
  {
    name: LEGACY_BOARD_IMPORTS_TABLE,
    columns: [
      { name: "entity_type", type: "TEXT", notNull: true },
      { name: "entity_id", type: "TEXT", notNull: true },
    ],
    unique: [["entity_type", "entity_id"]],
  },
] as const;

export type TicketKind = "issue" | "bug" | "feature" | "idea" | "research" | "other";

export interface ProjectTicket {
  readonly taskId: string;
  readonly refNumber: number | null;
  readonly kind: TicketKind;
  readonly trackId: string | null;
  readonly repo: string | null;
  readonly acceptanceCriteria: string;
  readonly reviewer: string | null;
  readonly originJson: string | null;
  readonly metadataJson: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
}

export interface TicketLink {
  readonly id: string;
  readonly sourceTaskId: string;
  readonly targetTaskId: string | null;
  readonly kind: string;
  readonly toType: string | null;
  readonly toRef: string | null;
  readonly toVersion: string | null;
  readonly state: string;
  readonly metadataJson: string;
  readonly createdBy: string;
  readonly createdAt: number;
}

export interface TicketReview {
  readonly id: string;
  readonly taskId: string;
  readonly round: number;
  readonly reviewer: string;
  readonly verdict: string;
  readonly summary: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ProjectTrack {
  readonly id: string;
  readonly projectId: string;
  readonly refNumber: number | null;
  readonly name: string;
  readonly summary: string;
  readonly position: number;
  readonly state: "active" | "archived";
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ProjectDecision {
  readonly id: string;
  readonly projectId: string;
  readonly refNumber: number | null;
  readonly title: string;
  readonly status: string;
  readonly summary: string;
  readonly optionsJson: string;
  readonly rationale: string;
  readonly supersededBy: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TicketView {
  readonly task: Task;
  readonly ticket: ProjectTicket;
  readonly links: readonly TicketLink[];
  readonly reviews: readonly TicketReview[];
}

export interface TicketChangeEvent {
  readonly seq: number;
  readonly operation: string;
  readonly taskId?: string;
}
