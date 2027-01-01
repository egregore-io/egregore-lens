import { useEffect, useMemo, useState } from "react";
import { useSettingsLook, type LensPlugin } from "@lens/plugin";
import { VideoEditor } from "./VideoEditor";
import { createVideoStorage, type SpeechModelOption } from "./storage";
import { Access } from "./Handoff";
import { DEFAULT_CURATED_SKILLS, resolveCuratedSkills, VIDEO_SKILLS } from "./skills";
import { SettingsRows } from "./SettingsRows";
import { createVideoHeaderFactory, VideoBarTools } from "./videoHeaderBridge";
import "./video.css";

const plugin: LensPlugin = {
  activate(ctx) {
    const loop = () => ctx.storage?.get<boolean>("loop", true) !== false;
    const speechModel = () => ctx.storage?.get<string>("speechModel", "openai/whisper-base") || "openai/whisper-base";
    const curatedSkills = () => resolveCuratedSkills(ctx.storage?.get<string[]>("curatedSkills", DEFAULT_CURATED_SKILLS));
    const saveSpeechModel = (model: string) => {
      void ctx.storage?.set("speechModel", model).catch(() => {});
    };

    ctx.surfaces.bind(
      "video",
      function ScopedEditor({ contextScopeBinding, params, surfaceInstanceId, handedFile }) {
        const ref = contextScopeBinding?.mode === "fixed" ? contextScopeBinding.target : contextScopeBinding?.scope;
        const paramProject = typeof params?.projectId === "string" ? params.projectId : "";
        const scope = ref?.kind === "lens.project" ? ref.id : paramProject;
        const store = useMemo(() => ctx.backend && createVideoStorage(ctx.backend, scope), [scope]);
        return <VideoEditor
          key={surfaceInstanceId || scope}
          store={store}
          plugins={ctx.plugins}
          loop={loop()}
          speechModel={speechModel()}
          onSpeechModel={saveSpeechModel}
          skills={curatedSkills()}
          paneId={surfaceInstanceId}
          projectScope={scope}
          handedFile={handedFile}
        />;
      },
      {
        header: createVideoHeaderFactory(),
        HeaderRightControls: VideoBarTools,
      },
    );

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

      const turnLoop = async (on: boolean) => {
        await saveSetting("loop", on, "Saved for new panes");
        setEnabled(on);
      };
      const chooseModel = async (next: string) => {
        setModel(next);
        await saveSetting("speechModel", next, "Saved default speech model");
      };
      const turnSkill = async (id: string, on: boolean) => {
        const next = on ? [...curated, id] : curated.filter((other) => other !== id);
        setCurated(next);
        await saveSetting("curatedSkills", next, "Saved curated video skills");
      };
      if (useSettingsLook()) return <SettingsRows loop={enabled} onLoop={turnLoop} model={model} models={models} onModel={chooseModel}
        curated={curated} onSkill={turnSkill} disabled={!ctx.storage || status === "Saving"} problem={status.startsWith("Could not") ? status : null} plugins={ctx.plugins} />;

      return <div className="lv-editor"><section className="lv-settings">
        <h2>Video settings</h2>
        <button aria-pressed={enabled} disabled={!ctx.storage || status === "Saving"} onClick={() => void turnLoop(!enabled)}>Loop new selections · {enabled ? "On" : "Off"}</button>

        <h3>Speech captions model</h3>
        <label>Default offline Whisper model
          <select
            aria-label="Default speech model"
            value={model}
            disabled={!ctx.storage || status === "Saving"}
            onChange={(e) => void chooseModel(e.target.value)}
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
                onChange={() => void turnSkill(skill.id, !checked)}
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
