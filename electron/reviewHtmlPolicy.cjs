const path = require("node:path");

// Shared by the HTML review capture and the Mock-ups host: which files a rendered HTML document may
// load from its root, the containment rule for those files, and the content security policy.
// No Electron imports, so the rules can be tested under plain Node.

const contentTypes = {
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const scriptTypes = new Set([".js", ".mjs"]);

function htmlPolicy({ scripts }) {
  return (
    "default-src 'none'; " +
    (scripts ? "script-src 'self' 'unsafe-inline'; " : "script-src 'none'; ") +
    "style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'none'; " +
    "frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'"
  );
}

// The review capture has always run the document's own scripts before freezing it.
const policy = htmlPolicy({ scripts: true });

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative &&
    !relative.startsWith(".." + path.sep) &&
    relative !== ".." &&
    !path.isAbsolute(relative) &&
    relative.split(path.sep).every((segment) => !segment.startsWith("."))
  );
}

module.exports = { contentTypes, scriptTypes, htmlPolicy, policy, inside };
