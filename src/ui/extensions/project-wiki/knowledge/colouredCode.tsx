import type { ReactNode } from "react";

const CSS_WORDS = /(?<comment>\/\*[\s\S]*?(?:\*\/|$))|(?<string>"[^"\n]*"?)|(?<keyword>@[a-z-]+|:root|:[a-z-]+(?=[\s{,:[])|\.[a-z][\w-]*(?=[\s:{,]))|(?<property>--[\w-]+|[a-z-]+(?=\s*:\s))|(?<number>#[0-9a-f]{3,8}\b|-?\b\d*\.?\d+(?:px|rem|ms|s|%)?(?![\w-]))|(?<function>[a-z-]+(?=\())|(?<punct>[{}()[\]:;,=])/gi;
const JSON_WORDS = /(?<property>"[^"\n]*"(?=\s*:))|(?<string>"[^"\n]*")|(?<number>-?\b\d+(?:\.\d+)?\b)|(?<keyword>\b(?:true|false|null)\b)|(?<punct>[{}[\]:,])/g;
const PROGRAM_WORDS = /(?<comment>\/\/[^\n]*)|(?<string>"[^"\n]*"|`[^`]*`)|(?<keyword>\b(?:import|from|export|default|function|const|let|return|if|for|of|in|await|async|new|throw|match|Some|Ok|Err|None|mut|continue|fn|this|self|true|false|null)\b)|(?<number>\b\d+\b)|(?<function>[A-Za-z_]\w*!?(?=\())|(?<property>\b[A-Za-z_]\w*(?=:\s))|(?<punct>[{}()[\]:;,=<>&|.?!])/g;
/** Commands, and languages that write their remarks the same way. */
const SCRIPT_WORDS = /(?<comment>(?<=^|\s)#[^\n]*)|(?<string>"[^"\n]*"|'[^'\n]*')|(?<number>(?<=\s)--?[a-zA-Z][\w-]*)|(?<keyword>(?<=^|\n)(?:nexus|npm|node|pnpm|curl|cargo|echo|export|from|import|def|async def)\b|\b(?:await|return|if|for|in|with|as)\b(?=\s))|(?<property>\b[A-Z][A-Z_]{3,}\b)/g;
const FOLDER_WORDS = /(?<property>[\w-]+(?=\/))|(?<punct>\/)|(?<string>[\w-]+\.json)|(?<keyword>[\w-]+\.css)/g;

/** The text in the colours Lens has for code. Together the parts are the text itself, letter by letter. */
export function colouredCode(name: string, text: string): ReactNode[] {
  const words = name.endsWith(".json") ? JSON_WORDS : name.endsWith(".css") ? CSS_WORDS : /\.(ts|tsx|cjs|rs)$/.test(name) ? PROGRAM_WORDS : /\.(sh|py|toml|txt)$/.test(name) ? SCRIPT_WORDS : FOLDER_WORDS;
  const out: ReactNode[] = [];
  let at = 0;
  for (const match of text.matchAll(words)) {
    const kind = Object.entries(match.groups ?? {}).find(([, part]) => part !== undefined)?.[0];
    out.push(text.slice(at, match.index), <i key={match.index} data-code={kind}>{match[0]}</i>);
    at = match.index + match[0].length;
  }
  out.push(text.slice(at));
  return out;
}
