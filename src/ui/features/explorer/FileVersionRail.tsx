import { Clock3, FileClock, X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import { PageComing } from "@/ui/design/patterns";
import type {
  FileVersionItem,
  FileVersionsResult,
} from "@/runtime/types/fileVersions";

export function FileVersionRail({
  path,
  catalog,
  selectedRecordId,
  loading,
  error,
  onClose,
  onSelect,
  onLoadOlder,
}: {
  path: string;
  catalog: FileVersionsResult | null;
  selectedRecordId?: string | null;
  loading: boolean;
  error?: string | null;
  onClose: () => void;
  onSelect: (item: FileVersionItem) => void;
  onLoadOlder: () => void;
}) {
  return (
    <aside className="file-version-rail" aria-label={`File history for ${fileName(path)}`}>
      <header className="file-version-rail-header">
        <div>
          <span className="file-version-rail-kicker">File history</span>
          <strong title={path}>{fileName(path)}</strong>
        </div>
        <IconButton
          aria-label="Close file history"
          onClick={onClose}
          title="Close file history"
          type="button"
          variant="ghost"
        >
          <X size={14} />
        </IconButton>
      </header>
      <div className="file-version-current" aria-current="true">
        <span className="file-version-icon"><FileClock size={14} /></span>
        <span><strong>Current</strong><small>Working file</small></span>
      </div>
      <div className="file-version-list" role="list">
        {catalog?.items.map((item) => (
          <div key={item.ref.record_id} role="listitem">
            <Button
              className="file-version-row"
              data-selected={selectedRecordId === item.ref.record_id ? "true" : "false"}
              onClick={() => onSelect(item)}
              title={`Open version from ${formatVersionTimestamp(item.ended_at_ns)}`}
              type="button"
              variant="ghost"
            >
              <Clock3 size={13} />
              <span>
                <strong>{formatVersionTimestamp(item.ended_at_ns)}</strong>
                <small>{versionDetail(item)}</small>
              </span>
            </Button>
          </div>
        ))}
        {loading ? (
          <PageComing
            className="file-version-status"
            shape="rows"
            label="Loading versions…"
          />
        ) : null}
        {!loading && catalog?.available && catalog.items.length === 0 ? (
          <div className="file-version-status">No earlier versions.</div>
        ) : null}
        {!loading && catalog && !catalog.available ? (
          <div className="file-version-status">Version recovery is not available for this session.</div>
        ) : null}
        {error ? <div className="file-version-error" role="alert">{error}</div> : null}
        {catalog?.has_before ? (
          <Button
            className="file-version-load-older"
            disabled={loading}
            onClick={onLoadOlder}
            size="xs"
            type="button"
            variant="ghost"
          >
            Load older versions
          </Button>
        ) : null}
      </div>
    </aside>
  );
}

export function formatVersionTimestamp(endedAtNs: number): string {
  const date = new Date(endedAtNs / 1_000_000);
  if (Number.isNaN(date.getTime())) return "Earlier version";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function versionDetail(item: FileVersionItem): string {
  if (!item.exists) return "File absent";
  const size = item.size_bytes == null ? null : formatBytes(item.size_bytes);
  return [humanizeKind(item.kind), size].filter(Boolean).join(" · ");
}

function humanizeKind(kind: string): string {
  const normalized = kind.replaceAll("_", " ").trim();
  return normalized ? normalized[0].toUpperCase() + normalized.slice(1) : "Changed";
}

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}
