import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";

export type OperatorKeyAttestation = {
  daemonBootId: string;
  pubkey: string;
  pid: number;
  issuedAtMs: number;
  expiresAtMs: number;
  sig: string;
};

export type SignedOperatorProof = {
  daemonBootId: string;
  action: string;
  targetDigest: string;
  nonce: string;
  issuedAtMs: number;
  attestation: OperatorKeyAttestation;
  sig: string;
};

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return "null";
}

export function canonicalTargetDigest(target: unknown): string {
  return createHash("sha256").update(canonicalJson(target), "utf8").digest("hex");
}

type Attested = { daemonBootId: string; attestation: OperatorKeyAttestation };
export type Register = (pubkey: string) => Promise<Attested | null>;

/** One ephemeral signing identity in the main process. No key material crosses IPC. */
export function createOperatorSigner() {
  const pair = generateKeyPairSync("ed25519");
  const pubkey = pair.publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  let current: { scope: string; pending: Promise<Attested>; expires: number } | undefined;

  async function enroll(scope: string, register: Register): Promise<Attested> {
    if (current?.scope === scope && current.expires > Date.now() + 30_000) return current.pending;
    const pending = register(pubkey).then(result => {
      const att = result?.attestation;
      if (!result || !att || att.pid !== process.pid || att.pubkey !== pubkey ||
          !result.daemonBootId || result.daemonBootId !== att.daemonBootId ||
          !Number.isSafeInteger(att.issuedAtMs) || !Number.isSafeInteger(att.expiresAtMs) ||
          att.expiresAtMs <= Date.now() || typeof att.sig !== "string" || !att.sig) {
        throw new Error("Nexus refused desktop registration");
      }
      if (current?.pending === pending) current.expires = att.expiresAtMs;
      return result;
    }).catch(error => {
      if (current?.pending === pending) current = undefined;
      throw error;
    });
    current = { scope, pending, expires: Infinity };
    return pending;
  }

  function proof({ daemonBootId, attestation }: Attested, action: string, target: unknown): SignedOperatorProof {
    const targetDigest = canonicalTargetDigest(target);
    const nonce = randomUUID();
    const issuedAtMs = Date.now();
    const bytes = ["nexus-operator-proof-v1", daemonBootId, action, targetDigest, nonce, issuedAtMs].join("\n");
    const sig = sign(null, Buffer.from(bytes), pair.privateKey).toString("base64");
    return { daemonBootId, action, targetDigest, nonce, issuedAtMs, attestation, sig };
  }
  return { enroll, proof };
}
