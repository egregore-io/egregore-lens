import type { MathPlugin } from "streamdown";
import rehypeKatex from "rehype-katex";
import remarkMath from "remark-math";
import "katex/dist/katex.min.css";

/**
 * Streamdown's native KaTeX math plugin.
 *
 * Math must be registered through streamdown's `plugins.math` slot rather than
 * as a raw `rehypePlugins` entry: streamdown hardens/sanitizes its HTML output
 * by default, and only the registered math plugin's markup is allowed past the
 * sanitizer. Importing the katex stylesheet here scopes it to the surfaces that
 * actually opt into math (the file viewer), so chat/notes don't pull it in.
 */
export const katexMathPlugin: MathPlugin = {
  name: "katex",
  type: "math",
  remarkPlugin: remarkMath,
  rehypePlugin: rehypeKatex,
};
