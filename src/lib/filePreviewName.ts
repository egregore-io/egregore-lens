/** C30 automatic preview exclusions apply to the filename, including a symlink's target name. */
export function isCredentialPreviewPath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /\.(key|pem|p12)$|token|secret|credential|^(\.env|id_rsa|id_ed25519)/i.test(name);
}
