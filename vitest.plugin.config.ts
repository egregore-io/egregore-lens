// LENS_PLUGIN_BIN=/path/to/nexus-lens vitest run --config vitest.plugin.config.ts
// Only swap the storage fixture. No test source or assertions change.
import { resolve } from "node:path";
import { defineConfig } from "vitest/config";
import base from "./vitest.config";

if (!process.env.LENS_PLUGIN_BIN) throw new Error("Set LENS_PLUGIN_BIN to the compiled nexus-lens executable");

export default defineConfig({
  ...base,
  plugins: [...(base.plugins ?? []), {
    name: "real-lens-worker",
    enforce: "pre",
    resolveId(id) {
      if (/(?:^|\/)__tests__\/guardedStore(?:\.ts)?$/.test(id)) {
        return resolve(__dirname, "src/stores/threads/__tests__/pluginFixture.ts");
      }
    },
  }],
  test: {
    ...base.test,
    include: [
      "src/host/pluginStore.real.test.ts",
      "src/host/{readOnce,mockupNotePlace,phonePerson,agentNames,withoutPython}.test.ts",
      "src/host/pluginOffAndOn.test.tsx",
      "src/host/commentCost.test.tsx", "src/host/commentRoundTrip.test.ts",
      "src/host/phoneDiscussions.real.test.ts",
      "src/stores/threads/relinkProjectRecipient.test.ts",
      "src/stores/threads/{fileDiscussions,sharedDiscussions,sharedReviews}.test.tsx",
      "src/reviews/{commands,fileAnswers,history,returns,unclearAnswer}.test.ts",
    ],
  },
});
