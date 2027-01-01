"use strict";

// Starting the service may create or replace the endpoint. Enroll against
// the resulting boot before either eager or on-demand Python startup.
async function desktopStartup(supervisor, register, report) {
  try {
    await supervisor.start();
  } catch (error) {
    report(error);
  }
  try {
    await register(supervisor.getStatus().nexusHome);
  } catch {
    // Preserve offline use. Every local request still needs a valid proof.
  }
}

module.exports = { desktopStartup };
