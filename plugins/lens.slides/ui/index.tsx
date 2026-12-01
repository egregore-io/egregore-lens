import "./SlidesEditor.css";
import type { LensPlugin, PluginContext, SeatedFileEditorProps } from "@lens/plugin";
import { toast } from "@/stores/toasts";
import { SlidesEditor } from "./SlidesEditor";

const plugin: LensPlugin = {
  activate(ctx: PluginContext) {
    if (!ctx.fileEditors) {
      throw new Error(
        "[plugin-gate] lens.slides: ctx.fileEditors unavailable on this host.",
      );
    }

    ctx.fileEditors.bind("slides", function SeatedSlidesEditor(
      props: SeatedFileEditorProps,
    ) {
      return (
        <SlidesEditor
          {...props}
          invoke={ctx.backend.invoke}
          notify={toast}
          onError={ctx.fail}
        />
      );
    });
  },
};

export default plugin;
