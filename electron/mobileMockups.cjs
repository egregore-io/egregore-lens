"use strict";
const { createMockupHost, MOCKUP_ORIGIN } = require("./mockupHostCore.cjs");
const host = createMockupHost();
const prefix = "/lens/mockup-data/";

// The authenticated renderer fetches inert bytes. Never serve user HTML or
// JS as an executable resource under the relay's trusted app origin.
async function serveMockup(req, res) {
  const path = req.url.split("?")[0].slice(prefix.length);
  const reply = await host.handle({ method: "GET", url: MOCKUP_ORIGIN + "/" + path });
  if (reply.status !== 200) return res.writeHead(404).end();
  const body = Buffer.from(reply.body);
  res.writeHead(200, {
    "Content-Type": "application/octet-stream", "Content-Length": body.length,
    "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
  });
  res.end(req.method === "HEAD" ? undefined : body);
}
module.exports = { mobileMockups: host, serveMockup, prefix };
