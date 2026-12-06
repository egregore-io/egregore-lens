const {
  MOCKUP_ORIGIN,
  MOCKUP_PARTITION,
  createMockupHost,
  isAllowedMockupRequest,
} = require("./mockupHostCore.cjs");

// T-332: binds the Mock-ups host to its own in-memory session. Call after app ready and before any
// mock-up <webview> attaches, so the partition is created here with these settings.
function installMockupHost(electronSession, options = {}) {
  const host = createMockupHost(options);
  const partition = electronSession.fromPartition(MOCKUP_PARTITION, { cache: false });
  partition.setPermissionRequestHandler((_web, _permission, respond) => respond(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on("will-download", (event) => event.preventDefault());
  partition.webRequest.onBeforeRequest((request, respond) => {
    respond({ cancel: !isAllowedMockupRequest(request) });
  });
  partition.protocol.handle("https", async (request) => {
    const answer = await host.handle({ method: request.method, url: request.url });
    return new Response(answer.body, { status: answer.status, headers: answer.headers });
  });

  // A mock-up guest stays on its document: no navigation, no new windows, no nested webviews.
  function guardGuest(contents) {
    if (!contents || contents.isDestroyed?.() || contents.session !== partition) return false;
    const stay = (event, url) => {
      if (typeof url === "string" && url.startsWith(MOCKUP_ORIGIN + "/") && event.isSameDocument) return;
      event.preventDefault();
    };
    for (const name of ["will-navigate", "will-frame-navigate", "will-redirect"]) contents.on(name, stay);
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.setAudioMuted(true);
    contents.setWebRTCIPHandlingPolicy?.("disable_non_proxied_udp");
    return true;
  }

  return { host, partition, partitionName: MOCKUP_PARTITION, guardGuest, isPartition: (name) => name === MOCKUP_PARTITION };
}

module.exports = { installMockupHost, MOCKUP_PARTITION, MOCKUP_ORIGIN };
