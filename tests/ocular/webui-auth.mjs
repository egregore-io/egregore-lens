import { labHumanCredentials } from "./live-drivers.mjs";

const loginVisible = `(() => {
  const name = document.querySelector("#nexus-login-name");
  const password = document.querySelector("#nexus-login-password");
  const submit = document.querySelector('button[type="submit"]');
  return !!(name && password && submit);
})()`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Drive the Webconsole's painted login form with the same human principal
 * minted by the packed WebSocket acceptance run. All mutations are real CDP
 * mouse/keyboard actions; evaluate is inspection-only. */
export async function signInWebui(client, {
  runId,
  timeoutMs = 15_000,
  pollMs = 200,
} = {}) {
  if (!(await client.evaluate(loginVisible))) return false;
  if (typeof runId !== "string" || runId.length === 0) {
    throw new Error("WebUI login is visible but the run id is unavailable");
  }

  const { name, password } = labHumanCredentials(runId);
  await client.clickSelector("#nexus-login-name");
  await client.typeText(name);
  await client.clickSelector("#nexus-login-password");
  await client.typeText(password);
  await client.clickSelector('button[type="submit"]');

  const deadline = Date.now() + timeoutMs;
  while (await client.evaluate(loginVisible)) {
    if (Date.now() > deadline) {
      throw new Error("timeout: visible WebUI sign-in did not complete");
    }
    await sleep(pollMs);
  }
  return true;
}
