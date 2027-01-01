import type { WorkspaceFileReadResult } from "@/lib/types";
import { Button } from "@/ui/design/primitives";
import { OpenInEditor } from "./OpenInEditor";
import { useVideoSource } from "./useVideoSource";

function Player({ file, onOpenDefault }: { file: WorkspaceFileReadResult; onOpenDefault?: () => void }) {
  const { src, problem, refuse } = useVideoSource(file.path, file.size_bytes, file.content_hash);
  const name = file.path.split(/[\\/]/).pop() ?? file.path;

  if (problem) {
    return (
      <div className="file-image-preview-error" role="alert">
        <strong>{problem}</strong>
        {onOpenDefault ? <Button size="sm" onClick={onOpenDefault}>Open in default app</Button> : null}
      </div>
    );
  }
  if (!src) return <div className="file-image-preview-loading" role="status" aria-busy="true">Loading video…</div>;
  return (
    <div className="file-image-preview-stage">
      <video className="file-image-preview-image" src={src} controls playsInline aria-label={name}
        onError={refuse} />
    </div>
  );
}

/** A video plays here, whether an editor can open it or not. */
export function VideoFileViewer(props: Parameters<typeof Player>[0]) {
  return <><Player {...props} /><OpenInEditor file={props.file} alone="Tools for the video" /></>;
}
