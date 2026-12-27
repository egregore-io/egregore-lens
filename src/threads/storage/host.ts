import { ipcLensStore, LensStoreError, pairedLensStore } from "./transport";

type Visit = () => number | null;
type Program = {
  name: string; kind: string; tier: string; contentChanged: boolean;
  agentId: string; sessionId: string; mintId: string; daemonBootId: string;
  enforceOperatorLoginProof?: boolean; operatorSessionUnlocked: boolean; delegationScope: string | null; operatorLoginEpoch: string | null;
  lensStoreQuery: Parameters<typeof ipcLensStore>[0];
};
type Connect = (options: { name: string; nexusHome: string; project: string }) => Promise<Program>;

function guard(visit: Visit) {
  const generation = visit();
  return () => {
    if (generation === null || visit() !== generation) throw new LensStoreError("conflict", "Lens source changed");
  };
}

function fingerprint(program: Program) {
  const fields = [program.agentId, program.sessionId, program.mintId, program.daemonBootId];
  const login = program.operatorSessionUnlocked === true
    ? typeof program.operatorLoginEpoch === "string" && !!program.operatorLoginEpoch.trim()
    : program.operatorSessionUnlocked === false && program.operatorLoginEpoch === null && program.enforceOperatorLoginProof === false;
  if (program.name !== "lens" || program.kind !== "system" || program.tier !== "system"
    || program.contentChanged !== false || !login
    || program.delegationScope !== "full_operator"
    || fields.some(value => typeof value !== "string" || !value.trim() || value.trim() !== value)) {
    throw new LensStoreError("forbidden", "Lens program delegation unavailable");
  }
  return JSON.stringify([...fields, program.operatorLoginEpoch, program.enforceOperatorLoginProof]);
}

/** Main process and CLI only. The Node SDK owns minting and the IPC connection. */
export async function localThreadStore(connectProgram: Connect, nexusHome: string, visit: Visit) {
  const check = guard(visit);
  async function connect() {
    check();
    const identity = await connectProgram({ name: "lens", nexusHome, project: "default" });
    check();
    return identity;
  }
  const initial = fingerprint(await connect());
  async function current() {
    const identity = await connect();
    if (fingerprint(identity) !== initial) throw new LensStoreError("conflict", "Lens login changed");
    return identity;
  }
  return ipcLensStore(async (method, params) => {
    const identity = await current();
    check();
    try {
      return await identity.lensStoreQuery(method, params);
    } finally {
      await current();
    }
  });
}

/** The pairing host supplies its authenticated fetch and the visit for that account and Gateway. */
export function pairedThreadStore(origin: string, send: typeof fetch, visit: Visit) {
  const gateway = new URL(origin);
  if (gateway.origin !== origin || gateway.protocol !== "https:") {
    throw new LensStoreError("forbidden", "Expected a paired HTTPS Gateway origin");
  }
  const check = guard(visit);
  return pairedLensStore(async request => {
    check();
    const response = await send(origin + request.path, {
      method: request.method, redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(30_000),
      ...(request.method === "POST" ? {
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(request.body),
      } : {}),
    });
    check();
    const body: unknown = await response.json();
    check();
    return { status: response.status, body };
  });
}

type Browser = { location: Pick<Location, "origin">; document: Pick<Document, "cookie">; fetch: typeof fetch };

/** The Gateway serves /lens/ and checks the paired browser session on each request. */
export function phoneThreadStore(visit: Visit, browser: Browser = window) {
  const origin = browser.location.origin;
  const token = () => browser.document.cookie.split(/;\s*/).find(pair => pair.startsWith("nexus_csrf="))?.slice(11);
  const csrf = token();
  return pairedThreadStore(origin, (url, init) => browser.fetch(url, {
    ...init, credentials: "same-origin", mode: "same-origin",
    headers: init?.method === "POST" && csrf ? { ...init.headers, "x-nexus-csrf": csrf } : init?.headers,
  }), () => origin === browser.location.origin && csrf === token() ? visit() : null);
}
