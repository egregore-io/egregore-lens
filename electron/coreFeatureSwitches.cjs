"use strict";

/**
 * Build-time feature switches for rolling out each core kind independently.
 * All switches default to `false` (off) so Lens behaves identically to today
 * and touches nothing for any disabled kind. Set in the build, never by the person.
 */
const BUILD_DEFAULTS = Object.freeze({
  filesLogsSearch: false,
  pluginRegistry: false,
  needsYou: false,
  settingsAndLook: false,
  projects: false,
});

function parseBuildFlag(envValue, defaultValue) {
  if (envValue === "1" || envValue === "true") return true;
  if (envValue === "0" || envValue === "false") return false;
  return defaultValue;
}

function resolveCoreFeatureSwitches(env = process.env) {
  return Object.freeze({
    filesLogsSearch: parseBuildFlag(env.LENS_CORE_ENABLE_FILES_LOGS_SEARCH, BUILD_DEFAULTS.filesLogsSearch),
    pluginRegistry: parseBuildFlag(env.LENS_CORE_ENABLE_PLUGIN_REGISTRY, BUILD_DEFAULTS.pluginRegistry),
    needsYou: parseBuildFlag(env.LENS_CORE_ENABLE_NEEDS_YOU, BUILD_DEFAULTS.needsYou),
    settingsAndLook: parseBuildFlag(env.LENS_CORE_ENABLE_SETTINGS_AND_LOOK, BUILD_DEFAULTS.settingsAndLook),
    projects: parseBuildFlag(env.LENS_CORE_ENABLE_PROJECTS, BUILD_DEFAULTS.projects),
  });
}

module.exports = { BUILD_DEFAULTS, resolveCoreFeatureSwitches };
