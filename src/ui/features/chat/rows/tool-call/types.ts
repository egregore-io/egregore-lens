export type ParsedXml = {
  tag: string;
  attrs: { key: string; value: string }[];
  body: string;
};

export type ShellTranscript = {
  cwd: string | null;
  transcript: string;
};
