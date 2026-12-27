import { it, expect, vi } from "vitest";
import { localThreadStore, pairedThreadStore, phoneThreadStore } from "./host";

const read = { subject: "threads", table: "comment_threads" };
const response = { rows: [], truncated: false, revision: 0, seq: 0, elapsedMs: 1, bootEpoch: "boot" };
function setup() {
  const query = vi.fn(async () => response);
  const identity = { name: "lens", kind: "system", tier: "system", contentChanged: false,
    agentId: "a", sessionId: "s", mintId: "m", daemonBootId: "boot", operatorSessionUnlocked: true,
    delegationScope: "full_operator", operatorLoginEpoch: "one", lensStoreQuery: query };
  const connectProgram = vi.fn(async () => ({ ...identity }));
  return { query, identity, connectProgram };
}
it("uses the verified local Lens registration and refuses a replaced login", async () => {
  const { query, identity, connectProgram } = setup();
  const store = await localThreadStore(connectProgram, "/home/test", () => 4);
  expect(await store.read(read)).toEqual(response);
  expect(connectProgram).toHaveBeenCalledWith({ name: "lens", nexusHome: "/home/test", project: "default" });
  expect(query).toHaveBeenCalledWith("lens.store.read", read);
  identity.operatorLoginEpoch = "two";
  await expect(store.read(read)).rejects.toThrow(/changed/);
  expect(query).toHaveBeenCalledTimes(1);
});
it.each([{ name: "other" }, { contentChanged: true }, { delegationScope: "" }, { operatorSessionUnlocked: false }])(
  "refuses an unavailable registration %o", async fields => {
    const { query, identity, connectProgram } = setup();
    Object.assign(identity, fields);
    await expect(localThreadStore(connectProgram, "/home/test", () => 1)).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
it("drops a late answer from a replaced source", async () => {
  const { query, connectProgram } = setup();
  let visit = 1;
  const store = await localThreadStore(connectProgram, "/home/test", () => visit);
  query.mockImplementationOnce(async () => { visit++; return response; });
  await expect(store.read(read)).rejects.toThrow(/changed/);
});
it("sends only to the selected paired Gateway and never follows redirects or retries", async () => {
  let visit = 4;
  const send = vi.fn(async () => new Response(JSON.stringify(response)));
  const store = pairedThreadStore("https://home.example", send, () => visit);
  expect(await store.read(read)).toEqual(response);
  expect(send).toHaveBeenCalledWith("https://home.example/api/v1/lens/store/read",
    expect.objectContaining({ redirect: "error", method: "POST", body: JSON.stringify(read) }));
  visit++;
  await expect(store.read(read)).rejects.toThrow(/changed/);
  expect(send).toHaveBeenCalledTimes(1);
});
it("honors the daemon's explicit pre-login delegation policy and rejects policy changes", async () => {
  const { identity, connectProgram } = setup();
  Object.assign(identity, { operatorSessionUnlocked: false, operatorLoginEpoch: null, enforceOperatorLoginProof: false });
  const store = await localThreadStore(connectProgram, "/home/test", () => 1);
  expect(await store.read(read)).toEqual(response);
  Object.assign(identity, { enforceOperatorLoginProof: true });
  await expect(store.read(read)).rejects.toThrow();
});
it("keeps the paired browser on its own origin and drops responses after a session change", async () => {
  const browser = {
    location: { origin: "https://phone.example" },
    document: { cookie: "theme=dark; nexus_csrf=first" },
    fetch: vi.fn(async () => new Response(JSON.stringify(response))),
  };
  const store = phoneThreadStore(() => 1, browser);
  await store.read(read);
  expect(browser.fetch).toHaveBeenCalledWith("https://phone.example/api/v1/lens/store/read",
    expect.objectContaining({ credentials: "same-origin", mode: "same-origin",
      headers: expect.objectContaining({ "x-nexus-csrf": "first" }) }));
  browser.fetch.mockImplementationOnce(async () => {
    browser.document.cookie = "nexus_csrf=second";
    return new Response(JSON.stringify(response));
  });
  await expect(store.read(read)).rejects.toThrow(/changed/);
  await expect(store.read(read)).rejects.toThrow(/changed/);
  expect(browser.fetch).toHaveBeenCalledTimes(2);
});
