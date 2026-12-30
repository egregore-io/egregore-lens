"use strict";

const { createHash } = require("node:crypto");
const path = require("node:path");

// Only match the legacy local-operator viewer. Explicit credential scopes
// cannot be proved by the local bridge and must never be combined with it.
function previousDismissals(dataHome, scope, viewer, lane, queue) {
  const name = viewer?.localOperatorName ?? viewer?.name;
  const project = viewer?.localOperatorProject ?? viewer?.project;
  const nodeId = viewer?.nodeId ?? viewer?.node_id;
  if (!name || !project || !nodeId || nodeId !== scope.nodeId ||
      name !== scope.name || project !== scope.project ||
      !lane?.agentId || !lane.expectedSessionId ||
      (queue.sessionId && queue.sessionId !== lane.expectedSessionId)) return [];
  const gateway = scope.gateway?.trim().replace(/\/+$/, "");
  if (!/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(gateway)) return [];
  const principal = ["local-operator", name, project];
  const encoded = JSON.stringify(["nexus-queue-dismissal-viewer", gateway, principal])
    .replace(/[\u007f-\uffff]/g, ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0"));
  const owner = createHash("sha256").update(encoded).digest("hex");
  const file = path.join(dataHome, "plugins", "lens.nexus", "data",
    "lens.plugins.lens.nexus.submission-inspection.db");
  if (!require("node:fs").existsSync(file)) return [];
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(`SELECT command AS commandId, client AS clientMessageId, evidence
      FROM queue_dismissal_acks WHERE viewer=? AND agent=? AND session=?`)
      .all(owner, lane.agentId, lane.expectedSessionId);
    return rows.filter(row => queue.commands.some(command =>
      command.commandId === row.commandId ||
      (row.clientMessageId && command.correlationOwned !== false &&
       row.clientMessageId === command.clientMessageId)));
  } finally {
    db.close();
  }
}

module.exports = { previousDismissals };
