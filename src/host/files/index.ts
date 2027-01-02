import { CoreFileEditor } from "./fileEdit";
import {
  openExternalEditor,
  readWorkspaceFile,
  readWorkspaceImageThumbnail,
  type ImageThumbnailEncoder,
} from "./fileRead";
import { readWorkspaceTree } from "./fileTree";

export { CoreFileEditor } from "./fileEdit";
export { openExternalEditor, readWorkspaceFile, readWorkspaceImageThumbnail } from "./fileRead";
export { readWorkspaceTree } from "./fileTree";

export interface CoreFilesService {
  handles(command: string): boolean;
  invoke(command: string, args: Record<string, unknown>): Promise<unknown>;
}

const HANDLED_COMMANDS = new Set([
  "workspace.read_workspace_file",
  "workspace.read_image_thumbnail",
  "workspace.read_workspace_tree",
  "workspace.begin_file_edit",
  "workspace.save_file_edit",
  "workspace.create_workspace_file",
  "workspace.rename_workspace_file",
  "workspace.begin_binary_file_edit",
  "workspace.read_binary_file_chunk",
  "workspace.stage_binary_edit_chunk",
  "workspace.save_binary_file_edit",
  "workspace.begin_staged_binary_file_edit",
  "workspace.save_staged_binary_file_edit",
  "workspace.discard_binary_file_edit",
  "workspace.open_external_editor",
]);

export function createCoreFilesService(options: {
  defaultCwd?: string;
  encodeThumbnail?: ImageThumbnailEncoder;
} = {}): CoreFilesService {
  const editor = new CoreFileEditor(options.defaultCwd);

  return {
    handles(command: string): boolean {
      return HANDLED_COMMANDS.has(command);
    },

    async invoke(command: string, args: Record<string, unknown>): Promise<unknown> {
      switch (command) {
        case "workspace.read_workspace_file":
          return readWorkspaceFile({
            path: String(args.path ?? ""),
            cwd: (args.cwd as string | null | undefined) ?? null,
            defaultCwd: options.defaultCwd,
            max_bytes: (args.max_bytes as number | null | undefined) ?? null,
            expected_path: (args.expected_path as string | null | undefined) ?? null,
            preview_project_id: (args.preview_project_id as string | null | undefined) ?? null,
          });

        case "workspace.read_image_thumbnail":
          return readWorkspaceImageThumbnail(
            {
              path: String(args.path ?? ""),
              expected_path: (args.expected_path as string | null | undefined) ?? null,
              max_bytes: typeof args.max_bytes === "number" ? args.max_bytes : undefined,
            },
            options.encodeThumbnail,
          );

        case "workspace.read_workspace_tree":
          return readWorkspaceTree({
            path: (args.path as string | null | undefined) ?? null,
            cwd: (args.cwd as string | null | undefined) ?? null,
            defaultCwd: options.defaultCwd,
            max_depth: (args.max_depth as number | null | undefined) ?? null,
            max_items: (args.max_items as number | null | undefined) ?? null,
          });

        case "workspace.begin_file_edit":
          return editor.beginTextEdit({
            path: String(args.path ?? ""),
            cwd: (args.cwd as string | null | undefined) ?? null,
          });

        case "workspace.save_file_edit":
          return editor.saveTextEdit({
            grant_id: String(args.grant_id ?? ""),
            path: String(args.path ?? ""),
            content: String(args.content ?? ""),
            action_id: String(args.action_id ?? ""),
            confirmed: args.confirmed as boolean | undefined,
          });

        case "workspace.create_workspace_file":
          return editor.createFile(String(args.folder ?? ""), String(args.name ?? ""));

        case "workspace.rename_workspace_file":
          return editor.renameFile(String(args.path ?? ""), String(args.name ?? ""));

        // The slides plugin needs a private path and a grant verified by the same host.
        // A chunk upload has neither. Publishing one as a staged file can truncate the deck.
        case "workspace.begin_staged_binary_file_edit":
          return {
            path: String(args.path ?? ""),
            editable: false,
            reason: "This host cannot stage a private copy for editing. Open the file in another editor.",
            grant_id: null,
            staged_path: null,
            size_bytes: null,
            sha256: null,
          };

        case "workspace.begin_binary_file_edit":
          return editor.beginBinaryEdit({
            path: String(args.path ?? ""),
            cwd: (args.cwd as string | null | undefined) ?? null,
          });

        case "workspace.read_binary_file_chunk":
          return editor.readBinaryChunk({
            path: String(args.path ?? ""),
            cwd: (args.cwd as string | null | undefined) ?? null,
            offset: Number(args.offset ?? 0),
            length: Number(args.length ?? 1024 * 1024),
          });

        case "workspace.stage_binary_edit_chunk":
          return editor.stageBinaryChunk({
            grant_id: String(args.grant_id ?? ""),
            offset: Number(args.offset ?? 0),
            bytes_base64: String(args.bytes_base64 ?? ""),
          });

        case "workspace.save_staged_binary_file_edit":
          return {
            path: String(args.path ?? ""),
            status: "refused",
            refusal: "stage_invalid",
            message: "This host cannot verify the staged file. The original is unchanged.",
            written: false,
            replayed: false,
            size_bytes: null,
          };

        case "workspace.save_binary_file_edit":
          return editor.saveBinaryEdit({
            grant_id: String(args.grant_id ?? ""),
            path: String(args.path ?? ""),
            bytes_base64: typeof args.bytes_base64 === "string" ? args.bytes_base64 : undefined,
            action_id: String(args.action_id ?? ""),
          });

        case "workspace.discard_binary_file_edit":
          return editor.discardBinaryEdit({ grant_id: String(args.grant_id ?? "") });

        case "workspace.open_external_editor":
          return openExternalEditor({
            path: String(args.path ?? ""),
            cwd: (args.cwd as string | null | undefined) ?? null,
            defaultCwd: options.defaultCwd,
            command: (args.command as string | null | undefined) ?? null,
          });

        default:
          throw new Error(`Unsupported core files command: ${command}`);
      }
    },
  };
}
