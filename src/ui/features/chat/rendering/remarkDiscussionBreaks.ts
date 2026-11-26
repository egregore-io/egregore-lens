import type { Break, Root, Text } from "mdast";
import { markdownLineEnding } from "micromark-util-character";
import type { Construct, Extension, State } from "micromark-util-types";
import type {} from "remark-parse";
import type { Plugin } from "unified";
import { visit } from "unist-util-visit";

const breakTag = /^<br[ \t]*\/?>[ \t]*$/i;

// A standalone <br> occupies just its own line. The standard HTML flow rule
// would also consume the following Markdown up to the next blank line.
const breakLine: Construct = {
  tokenize(effects, ok, nok) {
    if (this.interrupt) return nok; // Inside prose, the ordinary inline HTML rule handles it.
    return (first) => {
      const tag = effects.enter("htmlFlow");
      effects.enter("htmlFlowData");
      const readLine: State = (code) => {
        if (code !== null && !markdownLineEnding(code)) {
          effects.consume(code);
          return readLine;
        }
        effects.exit("htmlFlowData");
        effects.exit("htmlFlow");
        return breakTag.test(this.sliceSerialize(tag)) ? ok(code) : nok(code);
      };
      return readLine(first);
    };
  },
};

const breakAtTag = { [0x3c /* < */]: breakLine };
// Micromark resumes contentInitial after each link definition. Recognize a
// break there too so the next definition stays in the document's link table.
const syntax: Extension = { flow: breakAtTag, contentInitial: breakAtTag };

/** Parse the entire comment together so links can use definitions anywhere in it. */
export const remarkDiscussionBreaks: Plugin<[], Root> = function () {
  (this.data().micromarkExtensions ??= []).push(syntax);
  return (tree: Root) => {
    visit(tree, "html", (node, index, parent) => {
      if (!parent || index === undefined || !breakTag.test(node.value)) return;
      const br: Break = { type: "break", position: node.position };
      const next = parent.children[index + 1];
      if (next?.type === "paragraph" && node.position && next.position?.start.line === node.position.end.line + 1) {
        // A leading break sits inside the following prose, without a paragraph margin.
        next.children.unshift(br);
        parent.children.splice(index, 1);
        return index;
      }
      parent.children[index] = br;
    });

    // Comments preserve authored lines. Only split prose text in the parsed
    // tree: tables, list structure, code and reference destinations stay intact.
    visit(tree, "text", (node, index, parent) => {
      if (!parent || index === undefined || !/[\r\n]/.test(node.value)) return;
      const lines = node.value.split(/\r\n?|\n/);
      const parts: (Text | Break)[] = [];
      for (const [i, line] of lines.entries()) {
        if (i > 0) {
          const followsBreak = i === 1 && !lines[0] && parent.children[index - 1]?.type === "break";
          const precedesBreak = i === lines.length - 1 && !line && parent.children[index + 1]?.type === "break";
          if (!followsBreak && !precedesBreak) parts.push({ type: "break" });
        }
        if (line) parts.push({ type: "text", value: line });
      }
      parent.children.splice(index, 1, ...parts);
      return index + parts.length;
    });
  };
};
