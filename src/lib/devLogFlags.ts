export interface DevLogEnv {
  DEV?: boolean;
  VITE_LENS_PRESERVE_LOGGING?: string | boolean;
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
  if (!devLogCompileEnabled(env)) return false;
  if (isDisabled(env.VITE_LENS_DEV_LOGS)) return false;
  const specific =
    stream === "interaction"
      ? env.VITE_LENS_INTERACTION_LOGS
      : stream === "data"
        ? env.VITE_LENS_DATA_LOGS
        : env.VITE_LENS_RENDERER_LOGS;
  return !isDisabled(specific);
}

export function devLogCompileEnabled(env: DevLogEnv = import.meta.env): boolean {
  return Boolean(env.DEV) || isEnabled(env.VITE_LENS_PRESERVE_LOGGING);
}

function isEnabled(value: string | boolean | undefined): boolean {
  if (value === true) return true;
  if (value === undefined || value === null || value === "") return false;
  return !isDisabled(value);
}

function isDisabled(value: string | boolean | undefined): boolean {
  if (value === undefined || value === null || value === "") return false;
  return DISABLED_ENV_VALUES.has(String(value).trim().toLowerCase());
}
