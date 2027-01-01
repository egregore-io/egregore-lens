"use strict";

/**
 * In-app updater for Egregore Lens (Windows NSIS installer first, plus Linux AppImage/deb
 * packaging support).
 *
 * Security & reliability invariants:
 * 1. Privacy-strict version check: sends zero user/machine/install identifiers, cookies, or auth.
 * 2. Strict HTTPS + host allowlist enforced on every request and every redirect hop.
 * 3. Fail-closed SHA-256 verification against the release's companion checksum file, plus Ed25519
 *    and/or Windows Authenticode signature verification whenever keys/signatures are configured.
 * 4. Pre-install active-agent check via local Nexus daemon IPC: never interrupts running agent
 *    work without explicit user confirmation.
 * 5. Pre-install TOCTOU SHA-256 re-check, atomic pending-update handoff, and automatic rollback /
 *    relaunch of the previous version with a plain error message if installation fails.
 */

const { execFile: defaultExecFile, spawn: defaultSpawn } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { stripManagedGraphicsEnv } = require("./graphicsCard.cjs");
const { queryDaemonWorkingAgents } = require("./nexusRuntimeStore.cjs");

const DEFAULT_FEED_URL =
  "https://api.github.com/repos/egregore-io/egregore-lens/releases?per_page=20";
const DEFAULT_ALLOWED_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const PENDING_UPDATE_FILE = "pending-update.json";
const PENDING_UPDATE_CONFIRM_FILE = "pending-update-confirmed.json";
const DEFAULT_CONFIRM_TIMEOUT_SEC = 60;
const MAX_FEED_BYTES = 512 * 1024;
const MAX_CHECKSUM_BYTES = 64 * 1024;
const MAX_SIGNATURE_BYTES = 4 * 1024;
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB hard cap
const MAX_REDIRECTS = 5;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const STATIC_USER_AGENT = "Egregore-Lens";

function parseVersion(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ""}`,
  };
}

function compareVersions(rawA, rawB) {
  const a = parseVersion(rawA);
  const b = parseVersion(rawB);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    const xNum = typeof x === "number";
    const yNum = typeof y === "number";
    if (xNum && yNum) return x < y ? -1 : 1;
    if (xNum !== yNum) return xNum ? -1 : 1;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

function shouldIncludePrerelease(currentVersion, explicitOptIn = false) {
  if (explicitOptIn) return true;
  const parsed = parseVersion(currentVersion);
  if (!parsed) return false;
  return parsed.major === 0 || parsed.prerelease.length > 0;
}

function detectInstallKind({
  platform = process.platform,
  isPackaged = false,
  execPath = process.execPath,
  env = process.env,
  fsMod = fs,
} = {}) {
  if (!isPackaged) return "unpackaged";
  if (platform === "win32") return "windows_nsis";
  if (platform === "linux") {
    const appImage = typeof env?.APPIMAGE === "string" ? env.APPIMAGE.trim() : "";
    if (appImage) {
      try {
        if (fsMod.statSync(appImage).isFile()) return "linux_appimage";
      } catch {
        // fall through
      }
    }
    const resolvedExec = typeof execPath === "string" ? execPath : "";
    if (resolvedExec.startsWith("/opt/egregore-lens/")) {
      return "linux_deb";
    }
  }
  return "unsupported";
}

function summarizeReleaseNotes(rawBody, maxChars = 600) {
  if (typeof rawBody !== "string" || !rawBody.trim()) return "";
  let text = rawBody.replace(/\r\n/g, "\n");
  // Drop installation/checksum/verification sections that follow the plain summary.
  const sectionCutoff = text.search(/^##\s+(?:install|checksums?|sha-?256|verify|download|hashes)\b/im);
  if (sectionCutoff >= 0) {
    text = text.slice(0, sectionCutoff);
  }
  // Strip fenced code blocks and HTML tags.
  text = text.replace(/```[\s\S]*?```/g, " ");
  text = text.replace(/<[^>]+>/g, " ");
  // Convert markdown links [label](url) -> label and strip emphasis/headings/blockquotes.
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  const lines = text
    .split("\n")
    .map((line) =>
      line
        .replace(/^#+\s+/, "")
        .replace(/^>\s*/, "")
        .replace(/^[-*•]\s+/, "• ")
        .replace(/[*_`~]/g, "")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^[0-9a-f]{64}\b/i.test(line));

  const joined = lines.join("\n").trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function expectedAssetMatcher(installKind, arch = process.arch) {
  if (installKind === "windows_nsis" || installKind === "win32") {
    const safeArch = arch === "arm64" ? "arm64" : "x64";
    return {
      installerRe: new RegExp(
        `^Egregore_Lens-(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)-win32-${safeArch}-setup\\.exe$`,
      ),
      checksumCandidates: (assetName) => [
        `${assetName}.sha256`,
        `SHA256SUMS-win32-${safeArch}.txt`,
        "SHA256SUMS.txt",
      ],
    };
  }
  if (installKind === "linux_appimage") {
    const appArch = arch === "arm64" ? "aarch64" : "x86_64";
    const sumArch = arch === "arm64" ? "arm64" : "x64";
    return {
      installerRe: new RegExp(
        `^Egregore_Lens-(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)(?:-prealpha)?-linux-${appArch}\\.AppImage$`,
      ),
      checksumCandidates: (assetName) => [
        `${assetName}.sha256`,
        `SHA256SUMS-linux-${sumArch}.txt`,
        "SHA256SUMS.txt",
      ],
    };
  }
  if (installKind === "linux_deb") {
    const debArch = arch === "arm64" ? "arm64" : "amd64";
    const sumArch = arch === "arm64" ? "arm64" : "x64";
    return {
      installerRe: new RegExp(
        `^egregore-lens_(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)_${debArch}\\.deb$`,
      ),
      checksumCandidates: (assetName) => [
        `${assetName}.sha256`,
        `SHA256SUMS-linux-${sumArch}.txt`,
        "SHA256SUMS.txt",
      ],
    };
  }
  return null;
}

function selectBestUpdateRelease(
  releases,
  { currentVersion, installKind, arch = process.arch, includePrerelease = false } = {},
) {
  if (!Array.isArray(releases) || !parseVersion(currentVersion)) return null;
  const matcher = expectedAssetMatcher(installKind, arch);
  if (!matcher) return null;
  const allowPre = shouldIncludePrerelease(currentVersion, includePrerelease);

  let best = null;
  for (const rel of releases) {
    if (!rel || typeof rel !== "object") continue;
    if (rel.draft === true) continue;
    if (rel.prerelease === true && !allowPre) continue;
    const assets = Array.isArray(rel.assets) ? rel.assets : [];

    const installerAsset = assets.find((a) => {
      const name = typeof a?.name === "string" ? a.name.trim() : "";
      if (!name || name.startsWith("TRIAL-NOT-FOR-DISTRIBUTION-")) return false;
      return matcher.installerRe.test(name) && typeof a.browser_download_url === "string";
    });
    if (!installerAsset) continue;

    const checksumNames = matcher.checksumCandidates(installerAsset.name);
    const checksumAsset = checksumNames
      .map((candidate) =>
        assets.find(
          (a) =>
            typeof a?.name === "string" &&
            a.name === candidate &&
            typeof a.browser_download_url === "string",
        ),
      )
      .find(Boolean);
    if (!checksumAsset) continue;

    const sigAsset =
      assets.find(
        (a) =>
          typeof a?.name === "string" &&
          (a.name === `${installerAsset.name}.sha256.sig` || a.name === `${installerAsset.name}.sig`) &&
          typeof a.browser_download_url === "string",
      ) || null;

    const tagVersion = parseVersion(typeof rel.tag_name === "string" ? rel.tag_name : "");
    const assetMatch = matcher.installerRe.exec(installerAsset.name);
    const assetVersion = assetMatch ? parseVersion(assetMatch[1]) : null;
    const releaseVersion = tagVersion || assetVersion;
    if (!releaseVersion) continue;

    if (compareVersions(releaseVersion.normalized, currentVersion) <= 0) continue;
    if (best && compareVersions(releaseVersion.normalized, best.version) <= 0) continue;

    best = {
      version: releaseVersion.normalized,
      tag: typeof rel.tag_name === "string" ? rel.tag_name.trim() : `v${releaseVersion.normalized}`,
      name: typeof rel.name === "string" && rel.name.trim() ? rel.name.trim() : `Egregore Lens ${releaseVersion.normalized}`,
      prerelease: rel.prerelease === true,
      publishedAt: typeof rel.published_at === "string" ? rel.published_at : null,
      notes: summarizeReleaseNotes(rel.body),
      assetName: installerAsset.name,
      assetUrl: installerAsset.browser_download_url,
      assetSize: Number.isSafeInteger(installerAsset.size) && installerAsset.size > 0 ? installerAsset.size : null,
      checksumName: checksumAsset.name,
      checksumUrl: checksumAsset.browser_download_url,
      signatureName: sigAsset ? sigAsset.name : null,
      signatureUrl: sigAsset ? sigAsset.browser_download_url : null,
    };
  }
  return best;
}

function parseExpectedSha256(rawText, assetName) {
  if (typeof rawText !== "string" || !assetName) return null;
  const targetBase = path.basename(assetName);
  const matches = new Set();
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const digest = m[1].toLowerCase();
    const listedPath = m[2].trim().replace(/^\.\//, "");
    const listedBase = path.basename(listedPath);
    if (listedPath === assetName || listedBase === targetBase) {
      matches.add(digest);
    }
  }
  if (matches.size !== 1) return null;
  return Array.from(matches)[0];
}

function timingSafeHexEqual(aHex, bHex) {
  if (typeof aHex !== "string" || typeof bHex !== "string") return false;
  if (!/^[0-9a-f]{64}$/i.test(aHex) || !/^[0-9a-f]{64}$/i.test(bHex)) return false;
  const bufA = Buffer.from(aHex.toLowerCase(), "hex");
  const bufB = Buffer.from(bHex.toLowerCase(), "hex");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function decodeEd25519Signature(rawBuf) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length === 0) return null;
  if (rawBuf.length === 64) return rawBuf;
  const text = rawBuf.toString("utf8").trim();
  if (/^[0-9a-fA-F]{128}$/.test(text)) {
    return Buffer.from(text, "hex");
  }
  const b64 = text.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/=]{80,100}$/.test(b64)) {
    const decoded = Buffer.from(b64, "base64");
    if (decoded.length === 64) return decoded;
  }
  return null;
}

function verifyEd25519ChecksumSignature({ sha256Hex, assetName, signatureBuf, trustedPublicKeysPem }) {
  if (!Array.isArray(trustedPublicKeysPem) || trustedPublicKeysPem.length === 0) {
    return false;
  }
  const sig = decodeEd25519Signature(signatureBuf);
  if (!sig) return false;
  const canonicalPayload = Buffer.from(`${sha256Hex.toLowerCase()}  ${path.basename(assetName)}\n`, "utf8");
  const digestPayload = Buffer.from(sha256Hex.toLowerCase(), "hex");
  for (const keyPem of trustedPublicKeysPem) {
    if (typeof keyPem !== "string" || !keyPem.trim()) continue;
    try {
      if (crypto.verify(null, canonicalPayload, keyPem, sig)) return true;
      if (crypto.verify(null, digestPayload, keyPem, sig)) return true;
    } catch {
      // try next key
    }
  }
  return false;
}

function validateRemoteUrl(rawUrl, { allowedHosts = DEFAULT_ALLOWED_HOSTS, allowInsecureLocalhost = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ""));
  } catch {
    throw new Error("Update URL is invalid.");
  }
  const host = parsed.hostname.toLowerCase();
  const isLocal = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (parsed.protocol === "https:") {
    if (!allowedHosts.has(host) && !(allowInsecureLocalhost && isLocal)) {
      throw new Error(`Untrusted update host: ${host}`);
    }
    return parsed;
  }
  if (allowInsecureLocalhost && parsed.protocol === "http:" && isLocal) {
    return parsed;
  }
  throw new Error(`Update URL must use HTTPS: ${parsed.protocol}`);
}

function requestWithRedirects(
  rawUrl,
  {
    headers = {},
    allowedHosts = DEFAULT_ALLOWED_HOSTS,
    allowInsecureLocalhost = false,
    timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
    maxRedirects = MAX_REDIRECTS,
    onResponse,
  },
) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const visit = (targetUrl, hopsRemaining) => {
      let parsed;
      try {
        parsed = validateRemoteUrl(targetUrl, { allowedHosts, allowInsecureLocalhost });
      } catch (err) {
        done(err);
        return;
      }

      const client = parsed.protocol === "http:" ? http : https;
      const req = client.get(
        parsed,
        {
          headers: {
            "User-Agent": STATIC_USER_AGENT,
            ...headers,
          },
        },
        (res) => {
          const code = res.statusCode || 0;
          if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
            res.resume();
            if (hopsRemaining <= 0) {
              done(new Error("Too many redirects while contacting update server."));
              return;
            }
            let nextUrl;
            try {
              nextUrl = new URL(res.headers.location, parsed).toString();
            } catch {
              done(new Error("Invalid redirect URL from update server."));
              return;
            }
            visit(nextUrl, hopsRemaining - 1);
            return;
          }
          if (code < 200 || code >= 300) {
            res.resume();
            done(new Error(`Update server responded with HTTP ${code}.`));
            return;
          }
          Promise.resolve(onResponse(res)).then(
            (val) => done(null, val),
            (err) => {
              try {
                res.destroy();
              } catch {
                // ignore
              }
              done(err);
            },
          );
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error("Timed out contacting the update server."));
      });
      req.once("error", (err) => done(err));
    };

    visit(rawUrl, maxRedirects);
  });
}

async function fetchBoundedBuffer(url, options) {
  const maxBytes = options.maxBytes || MAX_FEED_BYTES;
  return requestWithRedirects(url, {
    ...options,
    onResponse: (res) =>
      new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error("Update response exceeded size limit."));
            return;
          }
          chunks.push(chunk);
        });
        res.once("error", reject);
        res.once("aborted", () => reject(new Error("Update download connection was interrupted.")));
        res.once("end", () => resolve(Buffer.concat(chunks)));
      }),
  });
}

async function streamDownloadWithSha256(
  url,
  destPartPath,
  {
    expectedSize = null,
    maxBytes = MAX_DOWNLOAD_BYTES,
    allowedHosts = DEFAULT_ALLOWED_HOSTS,
    allowInsecureLocalhost = false,
    timeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
    onProgress = null,
  } = {},
) {
  return requestWithRedirects(url, {
    allowedHosts,
    allowInsecureLocalhost,
    timeoutMs,
    onResponse: (res) =>
      new Promise((resolve, reject) => {
        const headerLen = Number(res.headers["content-length"]);
        const totalBytes =
          expectedSize && expectedSize > 0
            ? expectedSize
            : Number.isSafeInteger(headerLen) && headerLen > 0
              ? headerLen
              : null;
        if (totalBytes && totalBytes > maxBytes) {
          reject(new Error("Update download exceeds the maximum allowed size."));
          return;
        }
        const hash = crypto.createHash("sha256");
        const out = fs.createWriteStream(destPartPath, { flags: "w", mode: 0o600 });
        let bytesDownloaded = 0;
        let failed = false;

        const fail = (err) => {
          if (failed) return;
          failed = true;
          try {
            res.destroy();
          } catch {
            // ignore
          }
          try {
            out.destroy();
          } catch {
            // ignore
          }
          reject(err);
        };

        out.once("error", fail);
        res.once("error", fail);
        res.once("aborted", () => fail(new Error("The update download was interrupted.")));
        res.on("data", (chunk) => {
          if (failed) return;
          bytesDownloaded += chunk.length;
          if (bytesDownloaded > maxBytes) {
            fail(new Error("Update download exceeded maximum allowed size."));
            return;
          }
          hash.update(chunk);
          if (!out.write(chunk)) {
            res.pause();
            out.once("drain", () => {
              if (!failed) res.resume();
            });
          }
          if (typeof onProgress === "function") {
            onProgress({ bytesDownloaded, totalBytes });
          }
        });
        res.once("end", () => {
          if (failed) return;
          out.end(() => {
            if (failed) return;
            if (expectedSize && expectedSize > 0 && bytesDownloaded !== expectedSize) {
              reject(new Error("The update download was incomplete."));
              return;
            }
            if (Number.isSafeInteger(headerLen) && headerLen > 0 && bytesDownloaded !== headerLen) {
              reject(new Error("The update download was incomplete."));
              return;
            }
            resolve({ bytesDownloaded, sha256: hash.digest("hex") });
          });
        });
      }),
  });
}

async function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

function writeJsonAtomic(filePath, value, fsMod = fs) {
  let tmp = null;
  try {
    fsMod.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const suffix = crypto.randomBytes(6).toString("hex");
    tmp = `${filePath}.${process.pid}.${suffix}.tmp`;
    fsMod.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    fsMod.renameSync(tmp, filePath);
    tmp = null;
    return true;
  } catch {
    if (tmp) {
      try {
        fsMod.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
    return false;
  }
}

function verifyWindowsAuthenticode(filePath, expectedThumbprints, { execFileFn = defaultExecFile } = {}) {
  return new Promise((resolve) => {
    const expected = new Set(
      (Array.isArray(expectedThumbprints) ? expectedThumbprints : [])
        .map((t) => String(t || "").trim().toUpperCase())
        .filter(Boolean),
    );
    if (expected.size === 0) {
      resolve({ ok: false, reason: "no_pinned_thumbprints" });
      return;
    }
    const script =
      "param([string]$TargetPath) " +
      "$sig = Get-AuthenticodeSignature -LiteralPath $TargetPath; " +
      "[PSCustomObject]@{ Status = [string]$sig.Status; Thumbprint = if ($sig.SignerCertificate) { [string]$sig.SignerCertificate.Thumbprint } else { '' } } | ConvertTo-Json -Compress";
    execFileFn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script, "-TargetPath", filePath],
      { timeout: 15_000, encoding: "utf8", windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, reason: "authenticode_probe_failed" });
          return;
        }
        try {
          const parsed = JSON.parse(String(stdout || "").trim() || "{}");
          const status = String(parsed.Status || "").trim();
          const thumb = String(parsed.Thumbprint || "").trim().toUpperCase();
          if (status === "Valid" && expected.has(thumb)) {
            resolve({ ok: true, thumbprint: thumb });
            return;
          }
          resolve({ ok: false, reason: `authenticode_${status || "invalid"}` });
        } catch {
          resolve({ ok: false, reason: "authenticode_parse_failed" });
        }
      },
    );
  });
}

function renderWindowsApplyScript() {
  return [
    "param(",
    "  [Parameter(Mandatory=$true)][int]$WaitPid,",
    "  [Parameter(Mandatory=$true)][string]$InstallerPath,",
    "  [Parameter(Mandatory=$true)][string]$InstallDir,",
    "  [Parameter(Mandatory=$true)][string]$OldExePath,",
    "  [Parameter(Mandatory=$true)][string]$PendingPath",
    ")",
    "$ErrorActionPreference = 'Stop'",
    "$deadline = (Get-Date).AddSeconds(20)",
    "while ((Get-Date) -lt $deadline) {",
    "  $p = Get-Process -Id $WaitPid -ErrorAction SilentlyContinue",
    "  if (-not $p) { break }",
    "  Start-Sleep -Milliseconds 200",
    "}",
    "$exitCode = -1",
    "$errDetail = ''",
    "try {",
    "  $argLine = if ($InstallDir -and $InstallDir.Trim()) { '/S /D=' + $InstallDir.Trim() } else { '/S' }",
    "  $proc = Start-Process -FilePath $InstallerPath -ArgumentList $argLine -Wait -PassThru",
    "  $exitCode = [int]$proc.ExitCode",
    "} catch {",
    "  $errDetail = $_.Exception.Message",
    "}",
    "if ($exitCode -eq 0) {",
    "  Remove-Item -LiteralPath $InstallerPath -Force -ErrorAction SilentlyContinue",
    "  Start-Process -FilePath $OldExePath -WorkingDirectory $InstallDir | Out-Null",
    "  exit 0",
    "}",
    "try {",
    "  $pending = if (Test-Path -LiteralPath $PendingPath) { Get-Content -LiteralPath $PendingPath -Raw | ConvertFrom-Json } else { [PSCustomObject]@{} }",
    "  $pending | Add-Member -NotePropertyName status -NotePropertyValue 'failed' -Force",
    "  $pending | Add-Member -NotePropertyName exitCode -NotePropertyValue $exitCode -Force",
    "  $msg = if ($errDetail) { 'Could not start the installer (' + $errDetail + '). Your previous version stayed installed.' } else { 'The installer could not finish updating Egregore Lens (code ' + $exitCode + '). Your previous version stayed installed.' }",
    "  $pending | Add-Member -NotePropertyName error -NotePropertyValue $msg -Force",
    "  $tmp = $PendingPath + '.tmp'",
    "  ($pending | ConvertTo-Json -Depth 5) | Set-Content -LiteralPath $tmp -Encoding UTF8",
    "  Move-Item -LiteralPath $tmp -Destination $PendingPath -Force",
    "} catch {}",
    "if ($OldExePath -and (Test-Path -LiteralPath $OldExePath)) {",
    "  Start-Process -FilePath $OldExePath -ErrorAction SilentlyContinue | Out-Null",
    "}",
    "exit 1",
    "",
  ].join("\r\n");
}

function renderLinuxAppImageApplyScript() {
  return [
    "#!/bin/sh",
    "set -eu",
    'wait_pid="$1"',
    'appimage_path="$2"',
    'backup_path="$3"',
    'pending_path="$4"',
    'confirm_path="$5"',
    'confirm_timeout="${6:-60}"',
    "json_escape() {",
    "  printf '%s' \"$1\" | sed -e 's/\\\\/\\\\\\\\/g' -e 's/\"/\\\\\"/g' | tr '\\n\\r' '  '",
    "}",
    'rm -f "$confirm_path" 2>/dev/null || true',
    'wait_deadline=$(( $(date +%s) + 120 ))',
    'while kill -0 "$wait_pid" 2>/dev/null; do',
    '  if [ "$(date +%s)" -ge "$wait_deadline" ]; then',
    "    break",
    "  fi",
    "  sleep 0.2",
    "done",
    '"$appimage_path" >/dev/null 2>&1 &',
    "child_pid=$!",
    'confirm_deadline=$(( $(date +%s) + confirm_timeout ))',
    "confirmed=0",
    'exit_code=""',
    'while [ "$(date +%s)" -lt "$confirm_deadline" ]; do',
    '  if [ -f "$confirm_path" ]; then',
    "    confirmed=1",
    "    break",
    "  fi",
    '  if ! kill -0 "$child_pid" 2>/dev/null; then',
    "    rc=0",
    '    wait "$child_pid" || rc=$?',
    '    exit_code="$rc"',
    "    break",
    "  fi",
    "  sleep 0.2",
    "done",
    'if [ "$confirmed" -eq 0 ] && [ -f "$confirm_path" ]; then',
    "  confirmed=1",
    "fi",
    'if [ "$confirmed" -eq 1 ]; then',
    '  rm -f "$confirm_path" 2>/dev/null || true',
    "  exit 0",
    "fi",
    'if kill -0 "$child_pid" 2>/dev/null; then',
    '  kill "$child_pid" 2>/dev/null || true',
    "  sleep 0.5",
    '  kill -9 "$child_pid" 2>/dev/null || true',
    "fi",
    "restore_ok=0",
    'if [ -f "$backup_path" ]; then',
    '  if mv -f "$backup_path" "$appimage_path" 2>/dev/null; then',
    "    restore_ok=1",
    "  fi",
    "fi",
    'if [ "$restore_ok" -eq 1 ]; then',
    '  if [ -n "$exit_code" ]; then',
    '    err_msg="The updated AppImage exited before the window was ready (code ${exit_code}). Your previous version was restored."',
    "  else",
    '    err_msg="The updated AppImage did not finish starting in time. Your previous version was restored."',
    "  fi",
    '  esc_err=$(json_escape "$err_msg")',
    '  printf \'{"status":"failed","error":"%s"}\\n\' "$esc_err" > "${pending_path}.tmp" 2>/dev/null && mv -f "${pending_path}.tmp" "$pending_path" 2>/dev/null || true',
    '  "$appimage_path" >/dev/null 2>&1 &',
    "else",
    '  if [ -n "$exit_code" ]; then',
    '    err_msg="The updated AppImage exited before the window was ready (code ${exit_code}), and the previous version could not be restored automatically."',
    "  else",
    '    err_msg="The updated AppImage did not finish starting in time, and the previous version could not be restored automatically."',
    "  fi",
    '  esc_app=$(json_escape "$appimage_path")',
    '  esc_bak=$(json_escape "$backup_path")',
    '  esc_err=$(json_escape "$err_msg")',
    '  printf \'{"status":"failed","appImagePath":"%s","backupPath":"%s","error":"%s"}\\n\' "$esc_app" "$esc_bak" "$esc_err" > "${pending_path}.tmp" 2>/dev/null && mv -f "${pending_path}.tmp" "$pending_path" 2>/dev/null || true',
    "fi",
    "exit 1",
    "",
  ].join("\n");
}

function isPathInsideDir(targetPath, rootDir) {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function createAppUpdater({
  currentVersion,
  userDataDir,
  nexusHome = null,
  platform = process.platform,
  arch = process.arch,
  isPackaged = false,
  execPath = process.execPath,
  env = process.env,
  feedUrl = DEFAULT_FEED_URL,
  allowedHosts = DEFAULT_ALLOWED_HOSTS,
  allowInsecureLocalhost = false,
  trustedPublicKeysPem = [],
  expectedAuthenticodeThumbprints = [],
  requireSignature = false,
  includePrerelease = false,
  flushStorage = () => {},
  markClosing = () => {},
  quitApp = () => {},
  handoffGraceMs = 50,
  confirmTimeoutSec = DEFAULT_CONFIRM_TIMEOUT_SEC,
  onStatusChange = null,
  checkWorkingAgentsFn = null,
  spawnFn = defaultSpawn,
  execFileFn = defaultExecFile,
  fsMod = fs,
  now = Date.now,
} = {}) {
  const installKind = detectInstallKind({ platform, isPackaged, execPath, env, fsMod });
  const stagingRoot = path.join(userDataDir, "updates");
  const pendingPath = path.join(userDataDir, PENDING_UPDATE_FILE);
  const confirmPath = path.join(userDataDir, PENDING_UPDATE_CONFIRM_FILE);
  const supported = installKind === "windows_nsis" || installKind === "linux_appimage";
  const manualOnly = installKind === "linux_deb";

  let state = {
    supported,
    manualOnly,
    installKind,
    currentVersion: String(currentVersion || ""),
    status: "idle", // idle | checking | available | downloading | verifying | ready | installing | up_to_date | failed
    available: null,
    progress: null,
    staged: null,
    error: null,
    lastCheckedAt: null,
    lastOutcome: null,
  };
  let activeCheckPromise = null;
  let activeDownloadPromise = null;
  let installing = false;

  function emit() {
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange(getStatus());
      } catch {
        // ignore listener failure
      }
    }
  }

  function getStatus() {
    return {
      supported: state.supported,
      manualOnly: state.manualOnly,
      installKind: state.installKind,
      currentVersion: state.currentVersion,
      status: state.status,
      available: state.available
        ? {
            version: state.available.version,
            tag: state.available.tag,
            name: state.available.name,
            prerelease: state.available.prerelease,
            publishedAt: state.available.publishedAt,
            notes: state.available.notes,
            assetName: state.available.assetName,
            assetSize: state.available.assetSize,
          }
        : null,
      progress: state.progress ? { ...state.progress } : null,
      ready: Boolean(state.staged && state.status === "ready"),
      signatureStatus: state.staged ? state.staged.signatureStatus : null,
      error: state.error,
      lastCheckedAt: state.lastCheckedAt,
      lastOutcome: state.lastOutcome ? { ...state.lastOutcome } : null,
    };
  }

  function cleanupStagingDir() {
    try {
      fsMod.rmSync(stagingRoot, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }

  function isPendingUpgraded(pending) {
    const targetVersion = typeof pending?.targetVersion === "string" ? pending.targetVersion : "";
    const fromVersion = typeof pending?.fromVersion === "string" ? pending.fromVersion : "";
    return (
      pending?.status !== "failed" &&
      ((targetVersion &&
        compareVersions(currentVersion, targetVersion) >= 0 &&
        compareVersions(currentVersion, fromVersion) > 0) ||
        (fromVersion && compareVersions(currentVersion, fromVersion) > 0))
    );
  }

  function hasValidRetainedBackup(pending) {
    if (
      typeof pending?.backupPath !== "string" ||
      typeof pending?.appImagePath !== "string" ||
      !pending.backupPath.startsWith(`${pending.appImagePath}.bak-`) ||
      path.dirname(pending.backupPath) !== path.dirname(pending.appImagePath)
    ) {
      return false;
    }
    try {
      return Boolean(fsMod.existsSync(pending.backupPath));
    } catch {
      return false;
    }
  }

  function removeRetainedBackup(pending) {
    if (
      typeof pending?.backupPath === "string" &&
      typeof pending?.appImagePath === "string" &&
      pending.backupPath.startsWith(`${pending.appImagePath}.bak-`) &&
      path.dirname(pending.backupPath) === path.dirname(pending.appImagePath)
    ) {
      try {
        fsMod.rmSync(pending.backupPath, { force: true });
      } catch {
        // best-effort cleanup after confirmed startup
      }
    }
  }

  function readPendingUpdateRecord() {
    let raw = null;
    try {
      raw = fsMod.readFileSync(pendingPath, "utf8");
    } catch {
      return { missing: true, record: null };
    }
    try {
      const parsed = JSON.parse(raw);
      return { missing: false, record: parsed && typeof parsed === "object" ? parsed : null };
    } catch {
      try {
        fsMod.rmSync(pendingPath, { force: true });
      } catch {
        // ignore
      }
      return { missing: false, record: null };
    }
  }

  /**
   * Called early in `startLens()` before `createWindow`.
   * Only surfaces already-failed/unapplied updates here; when an upgraded version is still
   * booting, retains `pending-update.json` and any AppImage backup until workbench readiness
   * calls `confirmUpdateStartup()`.
   */
  function reconcilePendingUpdateOnStartup() {
    const { missing, record: pending } = readPendingUpdateRecord();
    if (missing || !pending) return null;

    if (isPendingUpgraded(pending)) {
      return null;
    }

    const retainUnresolvedRecovery = hasValidRetainedBackup(pending);
    if (!retainUnresolvedRecovery) {
      try {
        fsMod.rmSync(pendingPath, { force: true });
      } catch {
        // ignore
      }
    }
    cleanupStagingDir();

    const targetVersion = typeof pending?.targetVersion === "string" ? pending.targetVersion : "";
    const fromVersion = typeof pending?.fromVersion === "string" ? pending.fromVersion : "";
    const reason =
      typeof pending?.error === "string" && pending.error.trim()
        ? pending.error.trim()
        : targetVersion
          ? `Could not finish installing Egregore Lens ${targetVersion}, so ${currentVersion} is still running.`
          : "Could not finish installing the update, so the previous version is still running.";
    state.lastOutcome = {
      kind: "failed",
      fromVersion: fromVersion || null,
      targetVersion: targetVersion || null,
      message: reason,
    };
    emit();
    return state.lastOutcome;
  }

  /**
   * Called once the main workbench window confirms first paint (`lens:graphics-painted`).
   * Writes the confirmation marker for the Linux handoff helper, then removes the retained
   * backup, staging directory, and pending record.
   */
  function confirmUpdateStartup() {
    const { missing, record: pending } = readPendingUpdateRecord();
    if (missing || !pending) return null;

    const succeeded = isPendingUpgraded(pending);
    if (succeeded) {
      if (typeof pending?.confirmPath === "string" && pending.confirmPath === confirmPath) {
        const markerWritten = writeJsonAtomic(
          confirmPath,
          { confirmedAt: now(), version: String(currentVersion || ""), pid: process.pid },
          fsMod,
        );
        if (!markerWritten) {
          // Keep pending-update.json and the retained backup intact so the handoff helper
          // can roll back safely instead of killing an unconfirmed app with no backup left.
          return null;
        }
      }
      removeRetainedBackup(pending);
    }

    const retainUnresolvedRecovery = !succeeded && hasValidRetainedBackup(pending);
    if (!retainUnresolvedRecovery) {
      try {
        fsMod.rmSync(pendingPath, { force: true });
      } catch {
        // ignore
      }
    }
    cleanupStagingDir();

    const targetVersion = typeof pending?.targetVersion === "string" ? pending.targetVersion : "";
    const fromVersion = typeof pending?.fromVersion === "string" ? pending.fromVersion : "";
    if (succeeded) {
      state.lastOutcome = {
        kind: "updated",
        fromVersion: fromVersion || null,
        toVersion: String(currentVersion || ""),
        message: `Egregore Lens updated to ${currentVersion}.`,
      };
    } else {
      const reason =
        typeof pending?.error === "string" && pending.error.trim()
          ? pending.error.trim()
          : targetVersion
            ? `Could not finish installing Egregore Lens ${targetVersion}, so ${currentVersion} is still running.`
            : "Could not finish installing the update, so the previous version is still running.";
      state.lastOutcome = {
        kind: "failed",
        fromVersion: fromVersion || null,
        targetVersion: targetVersion || null,
        message: reason,
      };
    }
    emit();
    return state.lastOutcome;
  }

  async function checkForUpdates() {
    if (activeCheckPromise) return activeCheckPromise;
    if (activeDownloadPromise || installing) return getStatus();

    const lookupInstallKind =
      installKind === "unpackaged" || installKind === "unsupported"
        ? platform === "win32"
          ? "windows_nsis"
          : "linux_appimage"
        : installKind;

    activeCheckPromise = (async () => {
      state.status = "checking";
      state.error = null;
      emit();
      try {
        const buf = await fetchBoundedBuffer(feedUrl, {
          headers: { Accept: "application/vnd.github+json" },
          allowedHosts,
          allowInsecureLocalhost,
          maxBytes: MAX_FEED_BYTES,
        });
        const releases = JSON.parse(buf.toString("utf8"));
        const match = selectBestUpdateRelease(releases, {
          currentVersion,
          installKind: lookupInstallKind,
          arch,
          includePrerelease,
        });
        state.lastCheckedAt = now();
        if (match) {
          const sameAsStaged =
            state.staged &&
            state.staged.version === match.version &&
            state.staged.assetName === match.assetName &&
            fsMod.existsSync(state.staged.filePath);
          state.available = match;
          if (!sameAsStaged) {
            state.staged = null;
            state.status = "available";
          } else {
            state.status = "ready";
          }
          state.error = null;
        } else {
          state.available = null;
          state.staged = null;
          state.status = "up_to_date";
          state.error = null;
        }
      } catch (err) {
        state.lastCheckedAt = now();
        state.status = "failed";
        state.error = err && err.message ? err.message : "Could not check for updates.";
      } finally {
        activeCheckPromise = null;
        emit();
      }
      return getStatus();
    })();
    return activeCheckPromise;
  }

  async function downloadAndVerifyUpdate() {
    if (activeDownloadPromise) return activeDownloadPromise;
    if (installing) return getStatus();
    if (!supported) {
      state.error = manualOnly
        ? "Debian package updates must be installed manually from the release page."
        : "Automatic updates work only in the installed Egregore Lens app.";
      emit();
      return getStatus();
    }
    if (!state.available) {
      await checkForUpdates();
    }
    const target = state.available;
    if (!target) {
      return getStatus();
    }

    activeDownloadPromise = (async () => {
      const safeVer = target.version.replace(/[^0-9A-Za-z._-]/g, "_");
      const versionDir = path.join(stagingRoot, safeVer);
      const safeName = path.basename(target.assetName);
      const partPath = path.join(versionDir, `${safeName}.part`);
      const finalPath = path.join(versionDir, safeName);

      state.status = "downloading";
      state.error = null;
      state.staged = null;
      state.progress = { bytesDownloaded: 0, totalBytes: target.assetSize, percent: 0 };
      emit();

      try {
        fsMod.mkdirSync(versionDir, { recursive: true, mode: 0o700 });
        fsMod.rmSync(partPath, { force: true });

        // 1. Fetch companion SHA-256 checksum manifest first (fail closed if missing/malformed).
        const checksumBuf = await fetchBoundedBuffer(target.checksumUrl, {
          allowedHosts,
          allowInsecureLocalhost,
          maxBytes: MAX_CHECKSUM_BYTES,
        });
        const expectedSha256 = parseExpectedSha256(checksumBuf.toString("utf8"), safeName);
        if (!expectedSha256) {
          throw new Error("The release checksum file is missing or invalid. Your current version was not changed.");
        }

        // 2. Stream installer download while computing SHA-256 incrementally.
        let lastProgressEmit = 0;
        const { bytesDownloaded, sha256: actualSha256 } = await streamDownloadWithSha256(
          target.assetUrl,
          partPath,
          {
            expectedSize: target.assetSize,
            allowedHosts,
            allowInsecureLocalhost,
            onProgress: ({ bytesDownloaded: got, totalBytes }) => {
              const t = now();
              if (t - lastProgressEmit < 120 && (!totalBytes || got < totalBytes)) return;
              lastProgressEmit = t;
              const percent = totalBytes && totalBytes > 0 ? Math.min(100, Math.round((got / totalBytes) * 100)) : null;
              state.progress = { bytesDownloaded: got, totalBytes, percent };
              emit();
            },
          },
        );

        // 3. Verify SHA-256 (constant-time comparison).
        state.status = "verifying";
        state.progress = {
          bytesDownloaded,
          totalBytes: target.assetSize || bytesDownloaded,
          percent: 100,
        };
        emit();

        if (!timingSafeHexEqual(actualSha256, expectedSha256)) {
          throw new Error("The downloaded update did not match its SHA-256 checksum. Your current version was not changed.");
        }

        // 4. Signature verification (Ed25519 and/or Windows Authenticode when configured/required).
        const hasEd25519Keys = Array.isArray(trustedPublicKeysPem) && trustedPublicKeysPem.length > 0;
        const hasAuthenticodePins =
          platform === "win32" &&
          Array.isArray(expectedAuthenticodeThumbprints) &&
          expectedAuthenticodeThumbprints.length > 0;
        let signatureVerified = false;

        if (hasEd25519Keys || (requireSignature && !hasAuthenticodePins)) {
          if (!target.signatureUrl) {
            throw new Error("The update signature is missing. Your current version was not changed.");
          }
          const sigBuf = await fetchBoundedBuffer(target.signatureUrl, {
            allowedHosts,
            allowInsecureLocalhost,
            maxBytes: MAX_SIGNATURE_BYTES,
          });
          const ok = verifyEd25519ChecksumSignature({
            sha256Hex: actualSha256,
            assetName: safeName,
            signatureBuf: sigBuf,
            trustedPublicKeysPem,
          });
          if (!ok) {
            throw new Error("The update signature could not be verified. Your current version was not changed.");
          }
          signatureVerified = true;
        }

        if (hasAuthenticodePins) {
          const authRes = await verifyWindowsAuthenticode(partPath, expectedAuthenticodeThumbprints, {
            execFileFn,
          });
          if (!authRes.ok) {
            throw new Error("The Windows installer signature could not be verified. Your current version was not changed.");
          }
          signatureVerified = true;
        }

        if (requireSignature && !signatureVerified) {
          throw new Error("The update is not signed with a trusted key. Your current version was not changed.");
        }

        // 5. Promote verified payload atomically to final staging path.
        fsMod.renameSync(partPath, finalPath);
        state.staged = {
          version: target.version,
          tag: target.tag,
          assetName: safeName,
          filePath: finalPath,
          sha256: actualSha256,
          bytes: bytesDownloaded,
          signatureStatus: signatureVerified ? "verified" : "unsigned_canary",
        };
        state.status = "ready";
        state.error = null;
      } catch (err) {
        try {
          fsMod.rmSync(partPath, { force: true });
        } catch {
          // ignore
        }
        state.staged = null;
        state.status = "failed";
        state.error = err && err.message ? err.message : "Could not download the update.";
      } finally {
        activeDownloadPromise = null;
        emit();
      }
      return getStatus();
    })();

    return activeDownloadPromise;
  }

  async function inspectWorkingAgents() {
    if (typeof checkWorkingAgentsFn === "function") {
      return checkWorkingAgentsFn();
    }
    if (!nexusHome) {
      return { ok: true, unknown: false, workingAgents: [], reason: null };
    }
    const endpointPath = path.join(nexusHome, "daemon-ipc-endpoint.json");
    try {
      fsMod.statSync(endpointPath);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        // No Nexus daemon running on this machine.
        return { ok: true, unknown: false, workingAgents: [], reason: null };
      }
      return { ok: false, unknown: true, workingAgents: [], reason: err?.code || "endpoint_unreadable" };
    }
    return queryDaemonWorkingAgents(nexusHome, 2_500, fsMod);
  }

  async function waitForDetachedHandoff(child, graceMs = handoffGraceMs) {
    if (typeof child?.once !== "function") return;
    await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (typeof child.off === "function") {
          child.off("error", onError);
          child.off("spawn", onSpawn);
          child.off("exit", onExit);
        }
        if (err) reject(err);
        else resolve();
      };
      const onError = (err) => done(err || new Error("handoff spawn failed"));
      const onExit = (code, signal) => {
        if (code !== 0 || signal) {
          done(new Error(`handoff exited early (${signal || `code ${code}`})`));
        } else {
          done(null);
        }
      };
      const onSpawn = () => {
        const waitMs = Number.isFinite(graceMs) && graceMs > 0 ? graceMs : 0;
        if (waitMs === 0) {
          done(null);
          return;
        }
        timer = setTimeout(() => done(null), waitMs);
        if (typeof timer.unref === "function") timer.unref();
      };
      child.once("error", onError);
      child.once("exit", onExit);
      child.once("spawn", onSpawn);
    });
  }

  async function installReadyUpdate({ force = false } = {}) {
    if (installing) {
      return { ok: false, error: "update_already_installing", status: getStatus() };
    }
    if (!supported) {
      return {
        ok: false,
        error: manualOnly
          ? "Debian package updates must be installed manually from the release page."
          : "Automatic updates work only in the installed Egregore Lens app.",
        status: getStatus(),
      };
    }
    if (!state.staged || state.status !== "ready") {
      return { ok: false, error: "No verified update is ready to install.", status: getStatus() };
    }
    const staged = state.staged;
    if (!isPathInsideDir(staged.filePath, stagingRoot) || !fsMod.existsSync(staged.filePath)) {
      state.staged = null;
      state.status = "failed";
      state.error = "The downloaded update file is no longer available.";
      emit();
      return { ok: false, error: state.error, status: getStatus() };
    }

    // Reserve installation before awaiting async roster inspection so concurrent IPC calls
    // can never overlap or launch duplicate installers.
    installing = true;
    let preservePendingOnFailure = false;

    try {
      // Never install in the middle of an agent's work without explicit confirmation.
      if (!force) {
        const roster = await inspectWorkingAgents();
        const working = Array.isArray(roster?.workingAgents) ? roster.workingAgents : [];
        if (working.length > 0) {
          installing = false;
          return {
            ok: false,
            needsConfirmation: true,
            reason: "agents_working",
            activeAgents: working,
            status: getStatus(),
          };
        }
        if (roster?.unknown === true) {
          installing = false;
          return {
            ok: false,
            needsConfirmation: true,
            reason: "agents_unknown",
            activeAgents: [],
            status: getStatus(),
          };
        }
      }

      state.status = "installing";
      state.error = null;
      emit();

      // Pre-install TOCTOU verification: re-hash staged file right before launching.
      const diskSha256 = await hashFileSha256(staged.filePath);
      if (!timingSafeHexEqual(diskSha256, staged.sha256)) {
        throw new Error("The staged update file changed on disk before installation. Your current version was not changed.");
      }

      const pendingRecord = {
        fromVersion: String(currentVersion || ""),
        targetVersion: staged.version,
        targetTag: staged.tag,
        installKind,
        startedAt: now(),
        status: "installing",
      };

      if (installKind === "windows_nsis") {
        const installDir = path.dirname(execPath);
        if (!installDir || /[\r\n"\0]/.test(installDir)) {
          throw new Error("Could not determine a safe installation directory for Egregore Lens.");
        }
        if (!writeJsonAtomic(pendingPath, pendingRecord, fsMod)) {
          throw new Error("Could not record update recovery state before installing.");
        }
        const scriptPath = path.join(path.dirname(staged.filePath), "apply-update.ps1");
        fsMod.writeFileSync(scriptPath, renderWindowsApplyScript(), { encoding: "utf8", mode: 0o600 });

        await Promise.resolve(flushStorage());
        markClosing();

        const child = spawnFn(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            scriptPath,
            "-WaitPid",
            String(process.pid),
            "-InstallerPath",
            staged.filePath,
            "-InstallDir",
            installDir,
            "-OldExePath",
            execPath,
            "-PendingPath",
            pendingPath,
          ],
          {
            // Keep the detached helper outside the directory NSIS must rename.
            cwd: path.dirname(scriptPath),
            detached: true,
            windowsHide: true,
            stdio: "ignore",
            env: stripManagedGraphicsEnv(env),
          },
        );
        await waitForDetachedHandoff(child);
        if (typeof child?.unref === "function") child.unref();
        quitApp();
        return { ok: true, status: getStatus() };
      }

      if (installKind === "linux_appimage") {
        const appImagePath = String(env?.APPIMAGE || "").trim();
        if (!appImagePath) {
          throw new Error("Could not locate the running AppImage path.");
        }
        const existingPending = readPendingUpdateRecord().record;
        const reusedOriginalBackup =
          existingPending &&
          existingPending.appImagePath === appImagePath &&
          hasValidRetainedBackup(existingPending)
            ? existingPending.backupPath
            : null;
        const uniqueSuffix = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
        const siblingNew = `${appImagePath}.new-${uniqueSuffix}`;
        const siblingBak = reusedOriginalBackup || `${appImagePath}.bak-${uniqueSuffix}`;
        let backedUp = Boolean(reusedOriginalBackup);
        const restoreAppImage = () => {
          try {
            fsMod.rmSync(siblingNew, { force: true });
          } catch {
            // ignore
          }
          if (!backedUp) {
            return { attempted: false, restored: true, error: null };
          }
          try {
            fsMod.renameSync(siblingBak, appImagePath);
            backedUp = false;
            return { attempted: true, restored: true, error: null };
          } catch (restoreErr) {
            return { attempted: true, restored: false, error: restoreErr };
          }
        };

        try {
          fsMod.copyFileSync(staged.filePath, siblingNew);
          fsMod.chmodSync(siblingNew, 0o755);
          if (!reusedOriginalBackup) {
            if (fsMod.existsSync(siblingBak)) {
              throw new Error("Refusing to overwrite an existing AppImage backup.");
            }
            fsMod.renameSync(appImagePath, siblingBak);
            backedUp = true;
          }
          fsMod.renameSync(siblingNew, appImagePath);
        } catch (swapErr) {
          const restore = restoreAppImage();
          if (!restore.restored) {
            const msg = `Could not replace the AppImage (${swapErr?.message || "file in use"}), and the previous version could not be restored automatically (${restore.error?.message || "rename failed"}).`;
            writeJsonAtomic(
              pendingPath,
              {
                ...pendingRecord,
                status: "failed",
                appImagePath,
                backupPath: siblingBak,
                error: msg,
              },
              fsMod,
            );
            preservePendingOnFailure = true;
            throw new Error(msg);
          }
          throw new Error(
            `Could not replace the AppImage (${swapErr?.message || "file in use"}). Your previous version stayed intact.`,
          );
        }

        try {
          try {
            fsMod.rmSync(confirmPath, { force: true });
          } catch {
            // ignore
          }
          const appImagePending = {
            ...pendingRecord,
            appImagePath,
            backupPath: siblingBak,
            confirmPath,
          };
          if (!writeJsonAtomic(pendingPath, appImagePending, fsMod)) {
            throw new Error("Could not record update recovery state before installing.");
          }
          const scriptPath = path.join(path.dirname(staged.filePath), "apply-appimage-update.sh");
          fsMod.writeFileSync(scriptPath, renderLinuxAppImageApplyScript(), {
            encoding: "utf8",
            mode: 0o700,
          });

          // Flush renderer storage and mark the profile as closing BEFORE spawning the
          // exit-aware handoff helper so the incoming AppImage never collides with an
          // unmarked held single-instance lock.
          await Promise.resolve(flushStorage());
          markClosing();

          const timeoutArg = String(
            Number.isFinite(confirmTimeoutSec) && confirmTimeoutSec > 0
              ? Math.trunc(confirmTimeoutSec)
              : DEFAULT_CONFIRM_TIMEOUT_SEC,
          );
          const handoff = spawnFn(
            "/bin/sh",
            [scriptPath, String(process.pid), appImagePath, siblingBak, pendingPath, confirmPath, timeoutArg],
            {
              detached: true,
              stdio: "ignore",
              env: stripManagedGraphicsEnv(env),
            },
          );
          await waitForDetachedHandoff(handoff);
          if (typeof handoff?.unref === "function") handoff.unref();
        } catch (relaunchErr) {
          // Restore previous AppImage on sync throw, spawn error, or early helper exit.
          const restore = restoreAppImage();
          if (!restore.restored) {
            const msg = `Could not start the updated AppImage (${relaunchErr?.message || "launch failed"}), and the previous version could not be restored automatically (${restore.error?.message || "rename failed"}).`;
            writeJsonAtomic(
              pendingPath,
              {
                ...pendingRecord,
                status: "failed",
                appImagePath,
                backupPath: siblingBak,
                error: msg,
              },
              fsMod,
            );
            preservePendingOnFailure = true;
            throw new Error(msg);
          }
          throw new Error(
            `Could not start the updated AppImage (${relaunchErr?.message || "launch failed"}). Your previous version was restored.`,
          );
        }

        // Retain siblingBak on disk until the updated version confirms startup in
        // reconcilePendingUpdateOnStartup().
        quitApp();
        return { ok: true, status: getStatus() };
      }

      throw new Error("Installing this package format automatically is not enabled yet.");
    } catch (err) {
      installing = false;
      const remainingPending = preservePendingOnFailure ? null : readPendingUpdateRecord().record;
      if (!preservePendingOnFailure && !hasValidRetainedBackup(remainingPending)) {
        try {
          fsMod.rmSync(pendingPath, { force: true });
        } catch {
          // ignore
        }
      }
      state.status = "failed";
      state.error = err && err.message ? err.message : "Could not install the update.";
      emit();
      return { ok: false, error: state.error, status: getStatus() };
    }
  }

  function dismissOutcome() {
    if (!state.lastOutcome) return false;
    state.lastOutcome = null;
    emit();
    return true;
  }

  return {
    reconcilePendingUpdateOnStartup,
    confirmUpdateStartup,
    checkForUpdates,
    downloadAndVerifyUpdate,
    installReadyUpdate,
    dismissOutcome,
    getStatus,
  };
}

module.exports = {
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_FEED_URL,
  PENDING_UPDATE_CONFIRM_FILE,
  PENDING_UPDATE_FILE,
  STATIC_USER_AGENT,
  compareVersions,
  createAppUpdater,
  detectInstallKind,
  parseExpectedSha256,
  parseVersion,
  renderLinuxAppImageApplyScript,
  renderWindowsApplyScript,
  selectBestUpdateRelease,
  shouldIncludePrerelease,
  summarizeReleaseNotes,
  timingSafeHexEqual,
  validateRemoteUrl,
  verifyEd25519ChecksumSignature,
};
