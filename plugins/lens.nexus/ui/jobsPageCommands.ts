/**
 * Command layer for the redesigned Jobs page.
 *
 * Strictly separated from read-side facts and pure selectors so no function
 * lives inside store snapshots. Every mutation invokes the existing backend
 * command, normalizes operator-facing errors via `jobErrorText`, and
 * invalidates the relevant per-kind stores (`JobsStore`, `JobHistoryStore`,
 * `ScriptIdentitiesStore`).
 */

import { getJobHistoryStore } from "./jobHistoryStore";
import { getJobsStore } from "./jobsStore";
import {
  jobErrorText,
  type LoopDraft,
  type LoopsBackend,
} from "./loopsApi";
import type { NexusUi } from "./runtime";
import { isLocalOrBridgeGatewayUrl } from "./bridgeMcpGrants";
import { getScriptIdentitiesStore } from "./scriptIdentitiesStore";
import { canMutateScriptIdentities, scriptIdentitySourceKey } from "./systemIdentities";

export type JobCommandResult<T = void> = Readonly<
  | { ok: true; value: T }
  | { ok: false; error: string }
>;

export async function runJobNow(
  backend: LoopsBackend,
  loopId: string,
  jobName: string,
  ui?: NexusUi,
): Promise<JobCommandResult> {
  try {
    await backend.invoke("loops_run", { loopId });
    getJobsStore(backend, ui).invalidate();
    getJobHistoryStore(backend).invalidate(loopId);
    return { ok: true, value: undefined };
  } catch (err) {
    return {
      ok: false,
      error: jobErrorText(err) ?? `Could not run ${jobName}.`,
    };
  }
}

export async function setJobEnabled(
  backend: LoopsBackend,
  loopId: string,
  enabled: boolean,
  jobName: string,
  ui?: NexusUi,
): Promise<JobCommandResult> {
  try {
    await backend.invoke("loops_set_enabled", { loopId, enabled });
    getJobsStore(backend, ui).invalidate();
    return { ok: true, value: undefined };
  } catch (err) {
    return {
      ok: false,
      error: jobErrorText(err) ?? `Could not change the state of ${jobName}.`,
    };
  }
}

export async function deleteJob(
  backend: LoopsBackend,
  loopId: string,
  jobName: string,
  ui?: NexusUi,
): Promise<JobCommandResult> {
  try {
    await backend.invoke("loops_delete", { loopId });
    getJobsStore(backend, ui).invalidate();
    return { ok: true, value: undefined };
  } catch (err) {
    return {
      ok: false,
      error: jobErrorText(err) ?? `Could not delete ${jobName}.`,
    };
  }
}

export async function adoptMachineJob(
  backend: LoopsBackend,
  args: Readonly<{
    loopId: string;
    title: string;
    projectId?: string;
    ownerId?: string | null;
  }>,
  ui?: NexusUi,
): Promise<JobCommandResult<{ id: string | null }>> {
  try {
    const receipt = await backend.invoke<{ id?: string }>("loops_adopt", {
      loopId: args.loopId,
      ...(args.projectId ? { project: args.projectId } : {}),
      ...(args.ownerId ? { ownerId: args.ownerId } : {}),
    });
    getJobsStore(backend, ui).invalidate();
    return { ok: true, value: { id: receipt?.id ?? null } };
  } catch (err) {
    return {
      ok: false,
      error: jobErrorText(err) ?? `Could not adopt ${args.title}.`,
    };
  }
}

export async function saveJobDraft(
  backend: LoopsBackend,
  args: Readonly<{
    draft: LoopDraft;
    loopId?: string;
  }>,
  ui?: NexusUi,
): Promise<JobCommandResult> {
  try {
    await backend.invoke("loops_save", {
      draft: args.draft,
      ...(args.loopId ? { loopId: args.loopId } : {}),
    });
    getJobsStore(backend, ui).invalidate();
    if (args.loopId) {
      getJobHistoryStore(backend).invalidate(args.loopId);
    }
    return { ok: true, value: undefined };
  } catch (err) {
    return {
      ok: false,
      error:
        jobErrorText(err) ??
        "Could not save this job. Check its schedule, target and command.",
    };
  }
}

export async function setScriptIdentityState(
  backend: LoopsBackend,
  name: string,
  action: "revoke" | "restore",
  ui?: NexusUi,
): Promise<JobCommandResult> {
  const startKey = scriptIdentitySourceKey(ui);
  if (!canMutateScriptIdentities(ui)) {
    return {
      ok: false,
      error: "Script identity changes require the local Nexus Gateway.",
    };
  }
  const payload: Record<string, unknown> = { name };
  if (ui) {
    const snap = ui.store?.getSnapshot?.();
    const expectedGatewayUrl = (snap?.status?.gatewayUrl ?? "").trim();
    if (!expectedGatewayUrl || !isLocalOrBridgeGatewayUrl(expectedGatewayUrl)) {
      return {
        ok: false,
        error: "Script identity changes require the local Nexus Gateway.",
      };
    }
    payload.expectedGatewayUrl = expectedGatewayUrl;
    const expectedSourceGeneration = snap?.status?.sourceGeneration?.trim();
    if (expectedSourceGeneration) {
      payload.expectedSourceGeneration = expectedSourceGeneration;
    }
  }
  try {
    await backend.invoke(
      action === "revoke"
        ? "system_identity_revoke"
        : "system_identity_restore",
      payload,
    );
    if (scriptIdentitySourceKey(ui) === startKey) {
      getScriptIdentitiesStore(backend, ui).invalidate();
    }
    return { ok: true, value: undefined };
  } catch {
    return {
      ok: false,
      error: `Could not ${action} ${name}.`,
    };
  }
}
