// Keep the existing simulated network faults at the transport boundary.
import { pairedLensStore } from "@/threads/storage/transport";
import type { Parts } from "../sharedDiscussionsHost";

export const gatewayFixture: Parts["storage"] = async ({ ask }) =>
  pairedLensStore(({ method, path, ...request }) =>
    ask(path, 30_000, method === "POST" && "body" in request ? request.body : undefined));
