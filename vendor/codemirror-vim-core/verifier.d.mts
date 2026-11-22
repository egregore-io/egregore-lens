export declare const CORE: "@replit/codemirror-vim-core";
export declare const ADAPTER: "@replit/codemirror-vim";
export declare const APPROVED_TARBALL: string;
export declare class VimCoreVerificationError extends Error {}
export declare function provenance(): {
  upstream: { spec: string; integrity: string; vimJsSha256: string };
  patch: { file: string; sha256: string };
  output: { tarball: string; integrity: string; vimJsSha256: string };
};
export declare function assertApprovedCoreFile(file: string, what?: string): string;
export declare function verifyVimCoreInstall(projectRoot: string): { corePath: string; coreSha: string };
