import { fileNameOf } from "../files/paths.ts";

/** C30 automatic preview exclusions apply to the filename, including a symlink's target name. */
export function isCredentialPreviewPath(path: string): boolean {
  return /\.(key|pem|p12)$|token|secret|credential|^(\.env|id_rsa|id_ed25519)/i.test(fileNameOf(path));
}
