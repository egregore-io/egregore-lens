export type ParsedXml = {
  tag: string;
  attrs: { key: string; value: string }[];
  body: string;
};

export type ShellRun = {
  command: string;
  cwd: string | null;
  output: string;
};
