export type VideoSkill = {
  id: string;
  label: string;
  summary: string;
  source: string;
  defaultCurated: boolean;
  /** The same in the plain words of the settings rows. */
  plain: readonly [name: string, says: string];
};

export const VIDEO_SKILLS: readonly VideoSkill[] = [
  {
    id: "lens-video",
    label: "Lens video range edit",
    summary: "Direct timeline range proposals, render paths and project-space media rules.",
    source: "plugins/lens.video/skills/lens-video/SKILL.md",
    defaultCurated: true,
    plain: ["Cut by time", "Change a part of the timeline, and keep the files in the right place."],
  },
  {
    id: "hyperframes",
    label: "HyperFrames composition",
    summary: "Programmable HTML video scenes, transitions, motion and MP4 rendering.",
    source: "~/.agents/skills/hyperframes/SKILL.md",
    defaultCurated: true,
    plain: ["Scenes made in code", "Scenes, transitions and motion, made into a film."],
  },
  {
    id: "embedded-captions",
    label: "Embedded captions",
    summary: "Styled talking-head captions with visual identity presets.",
    source: "~/.agents/skills/embedded-captions/SKILL.md",
    defaultCurated: true,
    plain: ["Captions", "Styled words with the speaker."],
  },
  {
    id: "graphic-overlays",
    label: "Graphic overlays",
    summary: "Timed lower-thirds, data callouts and title cards over footage.",
    source: "~/.agents/skills/graphic-overlays/SKILL.md",
    defaultCurated: true,
    plain: ["Graphics over the picture", "Names, numbers and title cards."],
  },
  {
    id: "motion-graphics",
    label: "Motion graphics",
    summary: "Kinetic typography, stat hits and short title stings.",
    source: "~/.agents/skills/motion-graphics/SKILL.md",
    defaultCurated: false,
    plain: ["Motion graphics", "Moving type and short titles."],
  },
  {
    id: "faceless-explainer",
    label: "Faceless explainer",
    summary: "Narration, diagrams and music beds for topic explainers.",
    source: "~/.agents/skills/faceless-explainer/SKILL.md",
    defaultCurated: false,
    plain: ["Explainer without a face", "A voice, drawings and music."],
  },
];

export const DEFAULT_CURATED_SKILLS = VIDEO_SKILLS.filter((s) => s.defaultCurated).map((s) => s.id);

export function resolveCuratedSkills(ids?: unknown): VideoSkill[] {
  const valid = new Set(VIDEO_SKILLS.map((s) => s.id));
  const picked = Array.isArray(ids)
    ? ids.filter((v): v is string => typeof v === "string" && valid.has(v))
    : [];
  const list = picked.length ? picked : DEFAULT_CURATED_SKILLS;
  const set = new Set(["lens-video", ...list]);
  return VIDEO_SKILLS.filter((s) => set.has(s.id));
}
