// Re-export from the app-level boot entry so cold-boot extension registration
// does not pull the full extension host barrel (comments, markdown, references)
// into the initial main-*.js chunk (T-1875).
export { bundledExtensions } from "@/app/bundledExtensions";
