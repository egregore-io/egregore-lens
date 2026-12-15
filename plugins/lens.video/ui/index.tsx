import { useEffect, useMemo, useState } from "react";
import type { LensPlugin } from "@lens/plugin";
import { VideoEditor } from "./VideoEditor";
import { createVideoStorage, type SpeechModelOption } from "./storage";
import { Access } from "./Handoff";
import { DEFAULT_CURATED_SKILLS, resolveCuratedSkills, VIDEO_SKILLS } from "./skills";
import "./video.css";

const plugin: LensPlugin = {
  activate(ctx) {
    const loop = () => ctx.storage?.get<boolean>("loop", true) !== false;
    const speechModel = () => ctx.storage?.get<string>("speechModel", "openai/whisper-base") || "openai/whisper-base";
    const curatedSkills = () => resolveCuratedSkills(ctx.storage?.get<string[]>("curatedSkills", DEFAULT_CURATED_SKILLS));
    const saveSpeechModel = (model: string) => {
      void ctx.storage?.set("speechModel", model).catch(() => {});
    };

    ctx.surfaces.bind("video", function ScopedEditor({ contextScopeBinding, params }) {
      const ref = contextScopeBinding?.mode === "fixed" ? contextScopeBinding.target : contextScopeBinding?.scope;
      const paramProject = typeof params?.projectId === "string" ? params.projectId : "";
      const scope = ref?.kind === "lens.project" ? ref.id : paramProject;
      const store = useMemo(() => ctx.backend && createVideoStorage(ctx.backend, scope), [scope]);
      return <VideoEditor
        key={scope}
        store={store}
        plugins={ctx.plugins}
        loop={loop()}
        speechModel={speechModel()}
        onSpeechModel={saveSpeechModel}
        skills={curatedSkills()}
        projectScope={scope}
      />;
    });

    ctx.projectIntegrations?.bind("video", {
      Render({ mode, projectId }) {
        const store = useMemo(() => ctx.backend && createVideoStorage(ctx.backend, projectId), [projectId]);
        if (mode === "summary") {
          return <div className="lv-summary">
            <p>Project-scoped video editor with range comments, audio stems, speech captions and local ffmpeg export.</p>
          </div>;
        }
        return <div className="lv-project-host"><VideoEditor
          key={projectId}
          store={store}
          plugins={ctx.plugins}
          loop={loop()}
          speechModel={speechModel()}
          onSpeechModel={saveSpeechModel}
          skills={curatedSkills()}
          projectScope={projectId}
        /></div>;
      },
      open({ projectId }) {
        return {
          extensionId: "lens.video",
          surfaceId: "video",
          params: { projectId },
          title: "Video",
        };
      },
    });

    ctx.surfaces.bind("video-settings", function VideoSettings() {
      const [enabled, setEnabled] = useState(loop);
      const [model, setModel] = useState(speechModel);
      const [models, setModels] = useState<SpeechModelOption[]>([
        { id: "openai/whisper-base", label: "Whisper Base (fast, default)", cached: true },
        { id: "openai/whisper-large-v3-turbo", label: "Whisper Large v3 Turbo (higher accuracy)", cached: true },
      ]);
      const [curated, setCurated] = useState<string[]>(() => curatedSkills().map((s) => s.id));
      const [status, setStatus] = useState("");
      const store = useMemo(() => ctx.backend && createVideoStorage(ctx.backend, ""), []);

      useEffect(() => {
        if (!store?.speechModels) return;
        let alive = true;
        void store.speechModels().then((res) => {
          if (alive && res?.models?.length) setModels(res.models);
        }).catch(() => {});
        return () => { alive = false; };
      }, [store]);

      async function saveSetting(key: string, value: unknown, note: string) {
        setStatus("Saving");
        try {
          await ctx.storage!.set(key, value);
          setStatus(note);
        } catch {
          setStatus("Could not save this preference.");
        }
      }

      return <div className="lv-editor"><section className="lv-settings">
        <h2>Video settings</h2>
        <button aria-pressed={enabled} disabled={!ctx.storage || status === "Saving"} onClick={async () => {
          await saveSetting("loop", !enabled, "Saved for new panes");
          setEnabled(!enabled);
        }}>Loop new selections · {enabled ? "On" : "Off"}</button>

        <h3>Speech captions model</h3>
        <label>Default offline Whisper model
          <select
            aria-label="Default speech model"
            value={model}
            disabled={!ctx.storage || status === "Saving"}
            onChange={async (e) => {
              const next = e.target.value;
              setModel(next);
              await saveSetting("speechModel", next, "Saved default speech model");
            }}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>{m.label}{m.cached ? "" : " (not cached)"}</option>
            ))}
          </select>
        </label>

        <h3>Curated video skills</h3>
        <p>Choose which video skills appear in the Range editor selector so agents know how to edit and where rendered outputs live.</p>
        <div className="lv-skill-list">
          {VIDEO_SKILLS.map((skill) => {
            const locked = skill.id === "lens-video";
            const checked = locked || curated.includes(skill.id);
            return <label key={skill.id} className="lv-skill-item">
              <input
                type="checkbox"
                checked={checked}
                disabled={locked || !ctx.storage || status === "Saving"}
                onChange={async () => {
                  const next = checked ? curated.filter((id) => id !== skill.id) : [...curated, skill.id];
                  setCurated(next);
                  await saveSetting("curatedSkills", next, "Saved curated video skills");
                }}
              />
              <span><b>{skill.label}</b><small>{skill.summary} ({skill.source})</small></span>
            </label>;
          })}
        </div>

        <p role="status">{status}</p>
        <p>Projects, range comments, audio stems and exports are saved per project in Video storage. Local ffmpeg runs background MP4 exports automatically.</p>
        <Access plugins={ctx.plugins} />
      </section></div>;
    });
  },
};
export default plugin;
