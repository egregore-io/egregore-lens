export interface DevLogEnv {
  DEV?: boolean;
  VITE_LENS_DEV_LOGS?: string | boolean;
  VITE_LENS_INTERACTION_LOGS?: string | boolean;
  VITE_LENS_DATA_LOGS?: string | boolean;
  VITE_LENS_RENDERER_LOGS?: string | boolean;
}

const DISABLED_ENV_VALUES = new Set(["0", "false", "off", "no"]);

export function devLogStreamBuildEnabled(
  stream: "interaction" | "data" | "renderer",
  env: DevLogEnv = import.meta.env,
): boolean {
  if (!env.DEV) return false;
  if (isDisabled(env.VITE_LENS_DEV_LOGS)) return false;
  const specific =
    stream === "interaction"
      ? env.VITE_LENS_INTERACTION_LOGS
      : stream === "data"
        ? env.VITE_LENS_DATA_LOGS
        : env.VITE_LENS_RENDERER_LOGS;
  return !isDisabled(specific);
}

function isDisabled(value: string | boolean | undefined): boolean {
  if (value === undefined || value === null || value === "") return false;
  return DISABLED_ENV_VALUES.has(String(value).trim().toLowerCase());
}

