"use strict";

/**
 * Graphics card discovery, startup selection, and automatic fallback.
 *
 * Keeps hardware acceleration safe against black windows:
 * 1. Before applying a chosen card, writes a "trying" marker to disk.
 * 2. Only clears the marker once the first window renders with hardware compositing enabled.
 * 3. If the marker is still present on the next start, if the chosen card is missing, if
 *    Chromium falls back to software compositing (e.g. missing DRI3), or if the GPU process
 *    crashes twice at startup, Lens reverts to Automatic and records a one-time notice.
 */

const { execFileSync: defaultExecFileSync, execFile: defaultExecFile } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const GRAPHICS_STATE_FILE = "lens-graphics.json";
const AUTO_CARD_ID = "auto";
const LENS_GRAPHICS_ENV_APPLIED = "LENS_GRAPHICS_ENV_APPLIED";
const LENS_GRAPHICS_ENV_SNAPSHOT = "LENS_GRAPHICS_ENV_SNAPSHOT";
const GRAPHICS_OFFLOAD_ENV_KEYS = [
  "__NV_PRIME_RENDER_OFFLOAD",
  "__GLX_VENDOR_LIBRARY_NAME",
  "__VK_LAYER_NV_optimus",
  "DRI_PRIME",
];
const STARTUP_CRASH_WINDOW_MS = 60_000;
const STARTUP_CRASH_THRESHOLD = 2;
const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const EXTERNAL_KILL_REASONS = new Set(["killed", "oom"]);
const POSIX_EXTERNAL_KILL_EXIT_CODES = new Set([9, 15, 137, 143]);

/**
 * Return true when Chromium's GPU process was ended from outside (for example by earlyoom
 * or a system SIGTERM/SIGKILL) rather than crashing because of the graphics card/driver.
 */
function isExternalGpuTermination(reason, exitCode = null, { platform = process.platform } = {}) {
  const normalizedReason = typeof reason === "string" ? reason.trim().toLowerCase() : "";
  if (EXTERNAL_KILL_REASONS.has(normalizedReason)) {
    return true;
  }
  if (
    platform !== "win32" &&
    typeof exitCode === "number" &&
    Number.isInteger(exitCode) &&
    POSIX_EXTERNAL_KILL_EXIT_CODES.has(exitCode)
  ) {
    return true;
  }
  return false;
}

function pickAutomaticCard(selectableChoices) {
  if (!Array.isArray(selectableChoices) || selectableChoices.length < 2) {
    return null;
  }
  return selectableChoices.find((c) => c && !c.integrated) || null;
}

function pickBuiltinCard(selectableChoices) {
  if (!Array.isArray(selectableChoices) || selectableChoices.length === 0) {
    return null;
  }
  return selectableChoices.find((c) => c && c.integrated) || null;
}

function parseEnvSnapshot(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const out = {};
    for (const key of GRAPHICS_OFFLOAD_ENV_KEYS) {
      const val = parsed[key];
      if (val === null || val === undefined) {
        out[key] = null;
      } else if (typeof val === "string") {
        out[key] = val;
      } else {
        return null;
      }
    }
    return out;
  } catch {
    return null;
  }
}

function captureGraphicsEnvSnapshot(env = process.env) {
  const snapshot = {};
  for (const key of GRAPHICS_OFFLOAD_ENV_KEYS) {
    snapshot[key] =
      env && typeof env === "object" && Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined
        ? String(env[key])
        : null;
  }
  return snapshot;
}

function clearAppliedGraphicsEnv(env = process.env) {
  if (!env || typeof env !== "object") return false;
  if (env[LENS_GRAPHICS_ENV_APPLIED] !== "1") return false;
  const snapshot = parseEnvSnapshot(env[LENS_GRAPHICS_ENV_SNAPSHOT]);
  if (snapshot) {
    for (const key of GRAPHICS_OFFLOAD_ENV_KEYS) {
      if (snapshot[key] === null) {
        delete env[key];
      } else {
        env[key] = snapshot[key];
      }
    }
  } else {
    for (const key of GRAPHICS_OFFLOAD_ENV_KEYS) {
      delete env[key];
    }
  }
  delete env[LENS_GRAPHICS_ENV_APPLIED];
  delete env[LENS_GRAPHICS_ENV_SNAPSHOT];
  return true;
}

/**
 * Return a shallow copy of `env` with Lens-applied GPU offload overrides restored to the
 * inherited user environment (including absent keys) so child processes spawned by Lens
 * (Python bridge, Nexus, terminals, plugins, agents, external openers) never inherit Lens's
 * GPU choice while preserving any variables the user explicitly set before launching Lens.
 */
function stripManagedGraphicsEnv(env = process.env) {
  const copy = env && typeof env === "object" ? { ...env } : {};
  clearAppliedGraphicsEnv(copy);
  return copy;
}

/**
 * Determine whether Electron's `app.relaunch()` can safely restart Lens.
 * Under a Linux systemd `.service` unit (such as a user service with `Restart=no` and
 * `KillMode=control-group`), `app.relaunch()` spawns the new process inside the same cgroup and
 * systemd kills it as soon as the original process exits. Dev/unpackaged launches also cannot
 * relaunch reliably. In those cases the UI offers "Close Lens" instead of "Restart Lens".
 */
function detectCanSelfRestart({
  platform = process.platform,
  isPackaged = false,
  env = process.env,
  fsMod = fs,
} = {}) {
  if (!isPackaged) return false;
  if (platform === "linux") {
    if (typeof env?.INVOCATION_ID === "string" && env.INVOCATION_ID.trim()) {
      return false;
    }
    try {
      const cgroup = fsMod.readFileSync("/proc/self/cgroup", "utf8");
      for (const line of String(cgroup).split(/\r?\n/)) {
        const cgroupPath = line.split(":").slice(2).join(":").trim();
        const leaf = cgroupPath.split("/").filter(Boolean).pop() || "";
        if (leaf.endsWith(".service")) {
          return false;
        }
      }
    } catch {
      // Unreadable /proc/self/cgroup: treat as desktop launch
    }
  }
  return true;
}

const VENDOR_NVIDIA = "0x10de";
const VENDOR_AMD = "0x1002";
const VENDOR_INTEL = "0x8086";

function normalizePciBusId(raw) {
  const trimmed = String(raw || "").trim().toLowerCase();
  if (!trimmed) return "";
  // nvidia-smi emits 8-hex-digit domain ("00000000:01:00.0"); sysfs uses 4-digit ("0000:01:00.0").
  const m = trimmed.match(/^(?:0{4})?([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-9a-f])$/);
  return m ? m[1] : trimmed;
}

function formatGigabytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return null;
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) {
    // 16311 MiB (NVIDIA reportable VRAM on 16 GB cards) rounds cleanly to 16 GB.
    const rounded = gb >= 3 ? Math.round(gb) : Math.round(gb * 10) / 10;
    return `${rounded} GB`;
  }
  const mb = Math.round(bytes / (1024 * 1024));
  return mb > 0 ? `${mb} MB` : null;
}

function formatMemoryUsage(usedBytes, totalBytes) {
  if (!Number.isFinite(usedBytes) || usedBytes <= 0) return null;
  if (!Number.isFinite(totalBytes) || totalBytes <= 0) return null;
  const usedMb = Math.round(usedBytes / (1024 * 1024));
  if (usedMb <= 0) return null;
  const usedLabel = usedMb >= 1024 ? `${(usedMb / 1024).toFixed(1)} GB` : `${usedMb} MB`;
  const totalLabel = formatGigabytes(totalBytes);
  if (!totalLabel) return null;
  return `${usedLabel} of ${totalLabel}`;
}

function formatCardChoiceLabel(card) {
  if (!card || typeof card !== "object") return "";
  if (card.integrated) {
    if (card.vendor === VENDOR_AMD) return "AMD Radeon, in the processor";
    if (card.vendor === VENDOR_INTEL) return "Intel Graphics, in the processor";
    return card.name ? `${card.name}, in the processor` : "Graphics in the processor";
  }
  const name = String(card.name || "").trim() || "Graphics card";
  const mem = formatGigabytes(card.vramBytes);
  return mem ? `${name}, ${mem}` : name;
}

function formatCardShortName(card) {
  if (!card || typeof card !== "object") return "the selected graphics card";
  if (card.integrated) {
    if (card.vendor === VENDOR_AMD) return "AMD Radeon";
    if (card.vendor === VENDOR_INTEL) return "Intel Graphics";
  }
  return String(card.name || "").trim() || "the selected graphics card";
}

function defaultGraphicsState() {
  return {
    selectedCardId: AUTO_CARD_ID,
    selectedCardName: null,
    tryingCardId: null,
    tryingCardName: null,
    tryingFromAuto: false,
    tryingStartedAt: null,
    skipDedicatedOnce: false,
    fallbackNotice: null,
  };
}

function sanitizeGraphicsState(raw) {
  const base = defaultGraphicsState();
  if (!raw || typeof raw !== "object") return base;
  if (typeof raw.selectedCardId === "string" && raw.selectedCardId.trim()) {
    base.selectedCardId = raw.selectedCardId.trim();
  }
  if (typeof raw.selectedCardName === "string" && raw.selectedCardName.trim()) {
    base.selectedCardName = raw.selectedCardName.trim();
  }
  if (typeof raw.tryingCardId === "string" && raw.tryingCardId.trim()) {
    base.tryingCardId = raw.tryingCardId.trim();
  }
  if (typeof raw.tryingCardName === "string" && raw.tryingCardName.trim()) {
    base.tryingCardName = raw.tryingCardName.trim();
  }
  if (raw.tryingFromAuto === true) {
    base.tryingFromAuto = true;
  }
  if (typeof raw.tryingStartedAt === "number" && Number.isFinite(raw.tryingStartedAt)) {
    base.tryingStartedAt = Math.trunc(raw.tryingStartedAt);
  }
  if (raw.skipDedicatedOnce === true) {
    base.skipDedicatedOnce = true;
  }
  if (raw.fallbackNotice && typeof raw.fallbackNotice === "object") {
    const fn = raw.fallbackNotice;
    if (typeof fn.cardName === "string" && fn.cardName.trim()) {
      base.fallbackNotice = {
        cardId: typeof fn.cardId === "string" ? fn.cardId.trim() : "",
        cardName: fn.cardName.trim(),
        reason: typeof fn.reason === "string" ? fn.reason.trim() : "fallback",
        forThisStartOnly: fn.forThisStartOnly === true,
        fallbackTargetName:
          typeof fn.fallbackTargetName === "string" ? fn.fallbackTargetName.trim() : "",
        shown: fn.shown === true,
        at: typeof fn.at === "number" && Number.isFinite(fn.at) ? Math.trunc(fn.at) : 0,
      };
    }
  }
  return base;
}

function createGraphicsStateStore(filePath, { fsMod = fs } = {}) {
  return {
    filePath,
    load() {
      try {
        const raw = fsMod.readFileSync(filePath, "utf8");
        return sanitizeGraphicsState(JSON.parse(raw));
      } catch {
        return defaultGraphicsState();
      }
    },
    save(nextState) {
      const clean = sanitizeGraphicsState(nextState);
      let tmp = null;
      try {
        fsMod.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        const suffix = crypto.randomBytes(6).toString("hex");
        tmp = `${filePath}.${process.pid}.${suffix}.tmp`;
        fsMod.writeFileSync(tmp, `${JSON.stringify(clean, null, 2)}\n`, {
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
            // best-effort cleanup
          }
        }
        return false;
      }
    },
  };
}

function parseNvidiaSmiGpus(stdout) {
  const byBus = new Map();
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length < 3) continue;
    let nvidiaIndex = null;
    let name = "";
    let memMiB = NaN;
    let busId = "";
    if (parts.length >= 4 && /^\d+$/.test(parts[0])) {
      nvidiaIndex = Number(parts[0]);
      name = parts[1];
      memMiB = Number(parts[2]);
      busId = normalizePciBusId(parts[3]);
    } else {
      name = parts[0];
      memMiB = Number(parts[1]);
      busId = normalizePciBusId(parts[2]);
    }
    if (!busId) continue;
    byBus.set(busId, {
      nvidiaIndex,
      name,
      vramBytes: Number.isFinite(memMiB) && memMiB > 0 ? Math.round(memMiB * 1024 * 1024) : null,
    });
  }
  return byBus;
}

function readNvidiaProcModel(pciBusId, fsMod = fs) {
  if (!pciBusId) return "";
  const candidates = [
    `/proc/driver/nvidia/gpus/${pciBusId}/information`,
    `/proc/driver/nvidia/gpus/0000${pciBusId}/information`,
  ];
  for (const p of candidates) {
    try {
      const text = fsMod.readFileSync(p, "utf8");
      const m = text.match(/^Model:\s*(.+)$/im);
      if (m && m[1].trim()) return m[1].trim();
    } catch {
      // try next
    }
  }
  return "";
}

const DEFAULT_LINUX_VULKAN_ICD_DIRS = ["/etc/vulkan/icd.d", "/usr/share/vulkan/icd.d"];
const LINUX_VULKAN_ENABLE_FEATURES = ["Vulkan", "DefaultANGLEVulkan", "VulkanFromANGLE"];

function isSafeGpuLauncherPath(filePath) {
  return (
    typeof filePath === "string" &&
    filePath.length > 0 &&
    filePath.startsWith("/") &&
    !/[\s"'\0\r\n]/.test(filePath)
  );
}

function findLinuxVulkanIcdPath(
  vendor,
  { icdDirs = DEFAULT_LINUX_VULKAN_ICD_DIRS, fsMod = fs } = {},
) {
  const safeVendor = String(vendor || "").trim().toLowerCase();
  let preferredNames = [];
  let fallbackPattern = null;
  if (safeVendor === VENDOR_NVIDIA) {
    preferredNames = ["nvidia_icd.json", "nvidia_icd.x86_64.json", "nvidia_icd.aarch64.json"];
    fallbackPattern = /^nvidia_icd(?:\.[A-Za-z0-9_-]+)?\.json$/;
  } else if (safeVendor === VENDOR_AMD) {
    preferredNames = ["radeon_icd.json", "radeon_icd.x86_64.json", "radeon_icd.aarch64.json"];
    fallbackPattern = /^radeon_icd(?:\.[A-Za-z0-9_-]+)?\.json$/;
  } else if (safeVendor === VENDOR_INTEL) {
    preferredNames = [
      "intel_icd.json",
      "intel_icd.x86_64.json",
      "intel_hasvk_icd.json",
      "intel_hasvk_icd.x86_64.json",
    ];
    fallbackPattern = /^intel(?:_hasvk)?_icd(?:\.[A-Za-z0-9_-]+)?\.json$/;
  } else {
    return null;
  }

  const dirs = Array.isArray(icdDirs) ? icdDirs : DEFAULT_LINUX_VULKAN_ICD_DIRS;
  const isRegularFile = (candidatePath) => {
    if (!isSafeGpuLauncherPath(candidatePath)) return false;
    try {
      return Boolean(fsMod?.statSync?.(candidatePath)?.isFile?.());
    } catch {
      return false;
    }
  };

  for (const dir of dirs) {
    if (typeof dir !== "string" || !dir.trim()) continue;
    for (const fileName of preferredNames) {
      const candidate = path.join(dir, fileName);
      if (isRegularFile(candidate)) return candidate;
    }
    let entries = [];
    try {
      entries = fsMod.readdirSync(dir);
    } catch {
      continue;
    }
    const matched = entries
      .filter(
        (name) =>
          typeof name === "string" &&
          fallbackPattern.test(name) &&
          !/(?:i686|i386|32)\.json$/i.test(name),
      )
      .sort();
    for (const fileName of matched) {
      const candidate = path.join(dir, fileName);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
}

function mergeChromiumFeatures(existing, additions) {
  const out = [];
  const seen = new Set();
  for (const raw of String(existing || "").split(",")) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  for (const add of Array.isArray(additions) ? additions : []) {
    const trimmed = String(add || "").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join(",");
}

function applyChromiumSwitches(directives, { getSwitchValue = null, appendSwitch = null } = {}) {
  if (!directives || typeof appendSwitch !== "function") return;
  for (const sw of Array.isArray(directives.chromiumSwitches) ? directives.chromiumSwitches : []) {
    if (typeof sw === "string" && sw) {
      appendSwitch(sw);
    } else if (sw && typeof sw === "object" && typeof sw.name === "string" && sw.name) {
      if (sw.value === undefined) {
        appendSwitch(sw.name);
      } else {
        appendSwitch(sw.name, String(sw.value));
      }
    }
  }
  const features = Array.isArray(directives.chromiumFeatures) ? directives.chromiumFeatures : [];
  if (features.length > 0) {
    const existing = typeof getSwitchValue === "function" ? getSwitchValue("enable-features") || "" : "";
    const merged = mergeChromiumFeatures(existing, features);
    if (merged) {
      appendSwitch("enable-features", merged);
    }
  }
}

function detectLinuxGraphicsCards({
  drmRoot = "/sys/class/drm",
  icdDirs = DEFAULT_LINUX_VULKAN_ICD_DIRS,
  fsMod = fs,
  execFileSyncFn = defaultExecFileSync,
} = {}) {
  let entries = [];
  try {
    entries = fsMod.readdirSync(drmRoot);
  } catch {
    return [];
  }

  const cardDirs = entries
    .filter((name) => /^card\d+$/.test(name))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));

  let nvidiaByBus = null;
  const loadNvidiaInfo = () => {
    if (nvidiaByBus !== null) return nvidiaByBus;
    nvidiaByBus = new Map();
    try {
      const out = execFileSyncFn(
        "nvidia-smi",
        ["--query-gpu=index,name,memory.total,pci.bus_id", "--format=csv,noheader,nounits"],
        { timeout: DEFAULT_PROBE_TIMEOUT_MS, encoding: "utf8" },
      );
      nvidiaByBus = parseNvidiaSmiGpus(out);
    } catch {
      // nvidia-smi unavailable or timed out
    }
    return nvidiaByBus;
  };

  const cards = [];
  const seenBus = new Set();

  for (const cardName of cardDirs) {
    const devDir = path.join(drmRoot, cardName, "device");
    const readTrim = (rel) => {
      try {
        return String(fsMod.readFileSync(path.join(devDir, rel), "utf8")).trim();
      } catch {
        return "";
      }
    };
    const vendor = readTrim("vendor").toLowerCase();
    const device = readTrim("device").toLowerCase();
    if (!vendor || !device) continue;

    let realDev = "";
    try {
      realDev = fsMod.realpathSync(devDir);
    } catch {
      realDev = devDir;
    }
    const pciBusId = normalizePciBusId(path.basename(realDev));
    if (pciBusId && seenBus.has(pciBusId)) continue;
    if (pciBusId) seenBus.add(pciBusId);

    const bootVga = readTrim("boot_vga") === "1";
    const vramRaw = Number(readTrim("mem_info_vram_total"));
    let vramBytes = Number.isFinite(vramRaw) && vramRaw > 0 ? vramRaw : null;

    let renderNode = null;
    try {
      const drmNodes = fsMod.readdirSync(path.join(devDir, "drm"));
      renderNode = drmNodes.find((n) => /^renderD\d+$/.test(n)) || null;
    } catch {
      // ignore
    }

    let name = "";
    let integrated = false;
    let nvidiaIndex = null;

    if (vendor === VENDOR_NVIDIA) {
      const nv = loadNvidiaInfo().get(pciBusId);
      name = nv?.name || readNvidiaProcModel(pciBusId, fsMod) || "NVIDIA Graphics";
      if (!vramBytes && nv?.vramBytes) vramBytes = nv.vramBytes;
      if (Number.isInteger(nv?.nvidiaIndex) && nv.nvidiaIndex >= 0) nvidiaIndex = nv.nvidiaIndex;
      integrated = false;
    } else if (vendor === VENDOR_AMD) {
      const productName = readTrim("product_name");
      // Integrated AMD Ryzen graphics typically report boot_vga=1 with <= 2 GB dedicated carveout.
      integrated = bootVga && (!vramBytes || vramBytes <= 2 * 1024 * 1024 * 1024);
      name = productName || (integrated ? "AMD Radeon" : "AMD Radeon Graphics");
    } else if (vendor === VENDOR_INTEL) {
      integrated = bootVga || !vramBytes || vramBytes <= 2 * 1024 * 1024 * 1024;
      name = integrated ? "Intel Graphics" : "Intel Arc Graphics";
    } else {
      name = readTrim("product_name") || "Graphics card";
      integrated = bootVga && (!vramBytes || vramBytes <= 1024 * 1024 * 1024);
    }

    const card = {
      id: pciBusId ? `pci:${vendor}:${device}:${pciBusId}` : `drm:${cardName}:${vendor}:${device}`,
      vendor,
      device,
      pciBusId,
      renderNode,
      nvidiaIndex,
      bootVga,
      integrated,
      vramBytes,
      name,
      vulkanIcdPath: findLinuxVulkanIcdPath(vendor, { icdDirs, fsMod }),
    };
    card.shortName = formatCardShortName(card);
    card.label = formatCardChoiceLabel(card);
    cards.push(card);
  }

  // Sort discrete cards first (largest VRAM first), then integrated cards.
  cards.sort((a, b) => {
    if (a.integrated !== b.integrated) return a.integrated ? 1 : -1;
    const va = a.vramBytes || 0;
    const vb = b.vramBytes || 0;
    if (va !== vb) return vb - va;
    return a.id.localeCompare(b.id);
  });

  return cards;
}

function isWindowsIntegratedGpu(vendor, name) {
  const lower = String(name || "").toLowerCase();
  if (vendor === VENDOR_INTEL) {
    if (!/\barc\b/.test(lower)) return true;
    // Discrete Intel Arc GPUs use Pro or a letter-prefixed series (A380, A770M, B580, etc.).
    if (/\barc(?:\(tm\))?\s+(?:pro\b|[a-z]\d{2,4}[a-z]?\b)/.test(lower)) {
      return false;
    }
    // Integrated Core Ultra Arc GPUs: "Arc(TM) Graphics", "Arc 130V/140V", "Arc 130T/140T".
    if (/\barc(?:\(tm\))?\s+(?:graphics\b|\d{3}[vt]\b)/.test(lower)) {
      return true;
    }
    return false;
  }
  if (vendor === VENDOR_AMD) {
    // Discrete AMD Radeon models (RX, Pro, FirePro, Instinct, R5/R7/R9) are never integrated.
    if (/\b(?:rx|pro|firepro|instinct|r[579])\b/.test(lower)) return false;
    // Integrated AMD APUs: "Radeon(TM) Graphics", "Radeon Graphics", integrated APU series,
    // RDNA2/3/3.5 mobile APUs (610M/660M/680M/740M/760M/780M/840M/860M/880M/890M),
    // and Ryzen AI Max integrated graphics (8040S/8050S/8060S).
    if (
      /\bradeon(?:\(tm\))?\s+graphics\b/.test(lower) ||
      /\bvega\b/.test(lower) ||
      /\bradeon(?:\(tm\))?\s+(?:6[168]0|7[468]0|8[4689]0)m\b/.test(lower) ||
      /\bradeon(?:\(tm\))?\s+80[456]0s\b/.test(lower)
    ) {
      return true;
    }
    return false;
  }
  return false;
}

function parseWindowsVideoControllers(stdout) {
  let parsed = null;
  try {
    parsed = JSON.parse(String(stdout || "").trim() || "[]");
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  const cards = [];
  const seenIds = new Set();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.Name || "").trim();
    if (!name || /microsoft basic|remote display|virtual|indirect/i.test(name)) continue;
    const pnp = String(item.PNPDeviceID || "").trim();
    const venMatch = pnp.match(/VEN_([0-9A-F]{4})/i);
    const devMatch = pnp.match(/DEV_([0-9A-F]{4})/i);
    const vendor = venMatch ? `0x${venMatch[1].toLowerCase()}` : "";
    const device = devMatch ? `0x${devMatch[1].toLowerCase()}` : "";
    const qwRaw = Number(item.QwMemorySize);
    const vramRaw = Number(item.AdapterRAM);
    // Win32_VideoController.AdapterRAM is uint32 (caps at ~4 GB for larger cards);
    // prefer 64-bit HardwareInformation.qwMemorySize and omit capped uint32 values
    // rather than falsely labeling an 8/16 GB card as "4 GB".
    let vramBytes = null;
    if (Number.isFinite(qwRaw) && qwRaw > 0) {
      vramBytes = qwRaw;
    } else if (Number.isFinite(vramRaw) && vramRaw > 0 && vramRaw < 0xfff00000) {
      vramBytes = vramRaw;
    }
    const integrated = isWindowsIntegratedGpu(vendor, name);
    const normalizedPnp = pnp.toLowerCase();
    const id = normalizedPnp
      ? `win:${normalizedPnp}`
      : vendor && device
        ? `win:${vendor}:${device}:${name.toLowerCase()}`
        : `win:${name.toLowerCase()}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const card = {
      id,
      vendor,
      device,
      pciBusId: "",
      renderNode: null,
      nvidiaIndex: null,
      bootVga: integrated,
      integrated,
      vramBytes,
      name,
    };
    card.shortName = formatCardShortName(card);
    card.label = formatCardChoiceLabel(card);
    cards.push(card);
  }
  cards.sort((a, b) => {
    if (a.integrated !== b.integrated) return a.integrated ? 1 : -1;
    const va = a.vramBytes || 0;
    const vb = b.vramBytes || 0;
    if (va !== vb) return vb - va;
    return a.id.localeCompare(b.id);
  });
  return cards;
}

function detectWindowsGraphicsCards({ execFileSyncFn = defaultExecFileSync } = {}) {
  try {
    const out = execFileSyncFn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-Command",
        "$qw = @{}; Get-ItemProperty 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | ForEach-Object { if ($_.DriverDesc -and $_.'HardwareInformation.qwMemorySize') { $qw[$_.DriverDesc] = [int64]$_.'HardwareInformation.qwMemorySize' } }; Get-CimInstance Win32_VideoController | ForEach-Object { [PSCustomObject]@{ Name=$_.Name; AdapterRAM=$_.AdapterRAM; QwMemorySize=$qw[$_.Name]; PNPDeviceID=$_.PNPDeviceID } } | ConvertTo-Json -Compress",
      ],
      { timeout: DEFAULT_PROBE_TIMEOUT_MS, encoding: "utf8", windowsHide: true },
    );
    return parseWindowsVideoControllers(out);
  } catch {
    return [];
  }
}

function detectGraphicsCards({
  platform = process.platform,
  drmRoot = "/sys/class/drm",
  icdDirs = DEFAULT_LINUX_VULKAN_ICD_DIRS,
  fsMod = fs,
  execFileSyncFn = defaultExecFileSync,
} = {}) {
  if (platform === "darwin") return [];
  if (platform === "linux") return detectLinuxGraphicsCards({ drmRoot, icdDirs, fsMod, execFileSyncFn });
  if (platform === "win32") return detectWindowsGraphicsCards({ execFileSyncFn });
  return [];
}

function isSoftwareCompositingStatus(gpuFeatureStatus) {
  if (!gpuFeatureStatus || typeof gpuFeatureStatus !== "object") return false;
  const comp = String(gpuFeatureStatus.gpu_compositing || "").trim().toLowerCase();
  if (!comp) return false;
  return (
    comp.includes("software") ||
    comp === "disabled_off" ||
    comp === "unavailable_off" ||
    comp === "disabled_off_ok"
  );
}

function isHardwareCompositingEnabled(gpuFeatureStatus) {
  if (!gpuFeatureStatus || typeof gpuFeatureStatus !== "object") return false;
  const comp = String(gpuFeatureStatus.gpu_compositing || "").trim().toLowerCase();
  return comp === "enabled" || comp === "enabled_on" || comp === "enabled_force";
}

function computeLaunchDirectives(
  card,
  {
    platform = process.platform,
    icdDirs = DEFAULT_LINUX_VULKAN_ICD_DIRS,
    fsMod = fs,
  } = {},
) {
  const envSet = {};
  const envDelete = [];
  const chromiumSwitches = [];
  const chromiumFeatures = [];
  if (!card) return { envSet, envDelete, chromiumSwitches, chromiumFeatures };

  if (platform === "linux") {
    // On Linux, the display card (boot_vga = 1) is what Chromium uses by itself, so choosing it
    // needs no switches. Switching to the discrete GPU uses ANGLE on Vulkan (Chromium's Vulkan
    // backend selects the discrete GPU); the Vulkan ICD file check verifies Vulkan is installed
    // for that card before offering it. Main's process.env stays untouched.
    if (card.bootVga === true) {
      return { envSet, envDelete, chromiumSwitches, chromiumFeatures, linuxSystemDefault: true };
    }
    if (card.integrated) {
      return { envSet, envDelete, chromiumSwitches, chromiumFeatures };
    }
    const icdPath =
      card.vulkanIcdPath !== undefined
        ? card.vulkanIcdPath
        : findLinuxVulkanIcdPath(card.vendor, { icdDirs, fsMod });
    if (!icdPath) {
      return { envSet, envDelete, chromiumSwitches, chromiumFeatures };
    }
    chromiumSwitches.push(
      { name: "use-gl", value: "angle" },
      { name: "use-angle", value: "vulkan" },
      { name: "ignore-gpu-blocklist" },
    );
    chromiumFeatures.push(...LINUX_VULKAN_ENABLE_FEATURES);
  } else if (platform === "win32") {
    if (card.integrated) {
      chromiumSwitches.push("force_low_power_gpu");
    } else {
      chromiumSwitches.push("force_high_performance_gpu");
    }
  }
  return { envSet, envDelete, chromiumSwitches, chromiumFeatures };
}

function normalizeSwitchSignatureEntry(sw) {
  if (typeof sw === "string") return sw;
  if (sw && typeof sw === "object" && typeof sw.name === "string") {
    return sw.value === undefined ? sw.name : `${sw.name}=${sw.value}`;
  }
  return "";
}

function directiveSignature(directives) {
  if (!directives || typeof directives !== "object") return "";
  if (directives.linuxSystemDefault === true) {
    return JSON.stringify({ linuxSystemDefault: true });
  }
  const envSetEntries = Object.entries(directives.envSet || {}).sort(([a], [b]) => a.localeCompare(b));
  const switches = (directives.chromiumSwitches || [])
    .map(normalizeSwitchSignatureEntry)
    .filter(Boolean)
    .sort();
  const features = [...(directives.chromiumFeatures || [])].sort();
  if (envSetEntries.length === 0 && switches.length === 0 && features.length === 0) return "";
  const envDelete = [...(directives.envDelete || [])].sort();
  return JSON.stringify({
    envSet: envSetEntries,
    envDelete,
    chromiumSwitches: switches,
    chromiumFeatures: features,
  });
}

/**
 * Resolve detected hardware adapters into selectable choices that Lens can genuinely steer:
 * - On Linux, ANGLE-on-Vulkan always picks the discrete GPU while the display card (boot_vga=1)
 *   runs with no switches. Therefore only offer a choice when the displays are on the integrated
 *   card (boot_vga=1, integrated=true) AND there is exactly one discrete card with an installed
 *   Vulkan driver file. When displays are already on a discrete card or multiple discrete cards
 *   are present (so we cannot steer between them), offer nothing.
 * - On Windows, collapse same-class GPUs that emit identical Chromium switches into one class choice.
 */
function buildSelectableChoices(
  cards,
  {
    platform = process.platform,
    icdDirs = DEFAULT_LINUX_VULKAN_ICD_DIRS,
    fsMod = fs,
  } = {},
) {
  if (platform === "darwin" || !Array.isArray(cards) || cards.length === 0) {
    return [];
  }

  if (platform === "linux") {
    const validCards = cards.filter((c) => c && typeof c === "object" && c.id);
    const discreteCards = validCards.filter((c) => !c.integrated);
    const bootCards = validCards.filter((c) => c.bootVga === true);
    // If displays already hang on a discrete card, or there isn't exactly one discrete card beside
    // the integrated display card, we cannot steer reliably -> offer nothing.
    if (bootCards.length !== 1 || !bootCards[0].integrated) {
      return [];
    }
    if (discreteCards.length !== 1) {
      return [];
    }
    const discreteCard = discreteCards[0];
    const displayCard = bootCards[0];
    const discreteDir = computeLaunchDirectives(discreteCard, { platform, icdDirs, fsMod });
    if (!directiveSignature(discreteDir)) {
      return [];
    }
    return [
      { ...discreteCard, matchedCardIds: [discreteCard.id] },
      { ...displayCard, matchedCardIds: [displayCard.id] },
    ];
  }

  const bySignature = new Map();
  for (const card of cards) {
    if (!card || typeof card !== "object" || !card.id) continue;
    const directives = computeLaunchDirectives(card, { platform, icdDirs, fsMod });
    const sig = directiveSignature(directives);
    if (!sig) continue;
    if (!bySignature.has(sig)) bySignature.set(sig, []);
    bySignature.get(sig).push(card);
  }

  const choices = [];
  for (const group of bySignature.values()) {
    if (group.length === 1) {
      const card = group[0];
      choices.push({
        ...card,
        matchedCardIds: [card.id],
      });
      continue;
    }
    if (platform === "win32") {
      const integrated = Boolean(group[0].integrated);
      const id = integrated ? "win:class:low_power" : "win:class:high_performance";
      const label = integrated ? "Power-saving graphics" : "High-performance graphics";
      choices.push({
        id,
        vendor: "",
        device: "",
        pciBusId: "",
        renderNode: null,
        nvidiaIndex: null,
        bootVga: integrated,
        integrated,
        vramBytes: null,
        name: label,
        shortName: label,
        label,
        matchedCardIds: group.map((c) => c.id),
      });
    }
  }

  choices.sort((a, b) => {
    if (a.integrated !== b.integrated) return a.integrated ? 1 : -1;
    const va = a.vramBytes || 0;
    const vb = b.vramBytes || 0;
    if (va !== vb) return vb - va;
    return a.id.localeCompare(b.id);
  });
  return choices;
}

function formatFallbackMessage(
  cardName,
  { forThisStartOnly = false, fallbackTargetName = null } = {},
) {
  const safe = String(cardName || "").trim() || "the selected graphics card";
  const target = String(fallbackTargetName || "").trim() || "the built-in graphics";
  if (forThisStartOnly) {
    return `Lens could not draw on ${safe}, so it is using ${target} for this start and will try ${safe} again next time.`;
  }
  return `Lens could not draw on ${safe}, so it switched to ${target} for now.`;
}

/**
 * Run BEFORE `app.whenReady()` and BEFORE Chromium spawns its GPU process.
 * Enforces black-window safety:
 * - Unfinished prior trial (`tryingCardId` still present on disk) -> revert to Automatic.
 * - Selected card no longer present -> revert to Automatic.
 * - Valid chosen card -> write `tryingCardId` to disk first, then apply minimal env/switches.
 */
function prepareStartupGraphicsSelection({
  stateStore,
  cards,
  platform = process.platform,
  env = process.env,
  getSwitchValue = null,
  appendSwitch = null,
  icdDirs = DEFAULT_LINUX_VULKAN_ICD_DIRS,
  fsMod = fs,
  now = Date.now,
} = {}) {
  const state = stateStore ? stateStore.load() : defaultGraphicsState();
  const detectedCards = Array.isArray(cards) ? cards : [];
  const selectableChoices = buildSelectableChoices(detectedCards, { platform, icdDirs, fsMod });
  const emptyDirectives = () => ({
    envSet: {},
    envDelete: [],
    chromiumSwitches: [],
    chromiumFeatures: [],
  });

  if (platform === "darwin") {
    clearAppliedGraphicsEnv(env);
    return {
      supported: false,
      cards: [],
      detectedCards: [],
      appliedCard: null,
      directives: emptyDirectives(),
      revertedOnStartup: false,
      state,
    };
  }

  const applyDirectivesToProcess = (directives) => {
    if (env && typeof env === "object") {
      clearAppliedGraphicsEnv(env);
      const shouldMutateEnv =
        Object.keys(directives.envSet).length > 0 || directives.envDelete.length > 0;
      if (shouldMutateEnv) {
        const snapshot = captureGraphicsEnvSnapshot(env);
        for (const key of directives.envDelete) {
          delete env[key];
        }
        for (const [k, v] of Object.entries(directives.envSet)) {
          env[k] = v;
        }
        env[LENS_GRAPHICS_ENV_APPLIED] = "1";
        env[LENS_GRAPHICS_ENV_SNAPSHOT] = JSON.stringify(snapshot);
      }
    }
    applyChromiumSwitches(directives, { getSwitchValue, appendSwitch });
  };

  const builtinCard = pickBuiltinCard(selectableChoices);
  const builtinName = builtinCard?.shortName || "the built-in graphics";
  const initialSelectedCardId = state.selectedCardId || AUTO_CARD_ID;
  const initialSelectedCardName =
    initialSelectedCardId === AUTO_CARD_ID
      ? "Automatic"
      : state.selectedCardName ||
        selectableChoices.find((c) => c.id === initialSelectedCardId)?.shortName ||
        detectedCards.find((c) => c.id === initialSelectedCardId)?.shortName ||
        state.tryingCardName ||
        initialSelectedCardId;

  const applyCardForThisStart = (card, nextState, { revertedOnStartup = false, fallbackForThisStart = false } = {}) => {
    const directives = card
      ? computeLaunchDirectives(card, { platform, icdDirs, fsMod })
      : emptyDirectives();
    applyDirectivesToProcess(directives);
    return {
      supported: selectableChoices.length >= 2,
      cards: selectableChoices,
      detectedCards,
      appliedCard: card || null,
      directives,
      revertedOnStartup,
      fallbackForThisStart,
      initialSelectedCardId,
      initialSelectedCardName,
      state: nextState,
    };
  };

  // Guard A: Previous launch tried a card and never painted a hardware-composited frame.
  if (state.tryingCardId) {
    clearAppliedGraphicsEnv(env);
    const failedChoice =
      selectableChoices.find((c) => c.id === state.tryingCardId) ||
      detectedCards.find((c) => c.id === state.tryingCardId) ||
      null;
    const failedName =
      state.tryingCardName ||
      failedChoice?.shortName ||
      state.selectedCardName ||
      "the selected graphics card";
    const wasAutomatic = state.tryingFromAuto || state.selectedCardId === AUTO_CARD_ID;
    const fallbackCard =
      failedChoice && !failedChoice.integrated && builtinCard ? builtinCard : null;
    const nextState = wasAutomatic
      ? {
          ...defaultGraphicsState(),
          selectedCardId: AUTO_CARD_ID,
          skipDedicatedOnce: false,
          fallbackNotice: {
            cardId: state.tryingCardId,
            cardName: failedName,
            reason: "previous_start_incomplete",
            forThisStartOnly: true,
            fallbackTargetName: builtinName,
            shown: false,
            at: now(),
          },
        }
      : {
          ...defaultGraphicsState(),
          selectedCardId: fallbackCard ? fallbackCard.id : AUTO_CARD_ID,
          selectedCardName: fallbackCard ? fallbackCard.shortName : null,
          skipDedicatedOnce: false,
          fallbackNotice: {
            cardId: state.tryingCardId,
            cardName: failedName,
            reason: "previous_start_incomplete",
            forThisStartOnly: false,
            fallbackTargetName: fallbackCard ? fallbackCard.shortName : "Automatic",
            shown: false,
            at: now(),
          },
        };
    stateStore?.save(nextState);
    return applyCardForThisStart(fallbackCard, nextState, {
      revertedOnStartup: true,
      fallbackForThisStart: wasAutomatic,
    });
  }

  // Automatic mode: default to the dedicated graphics card when one exists, otherwise built-in.
  // If the previous start triggered a one-start fallback (`skipDedicatedOnce`), run THIS start
  // on the built-in card and clear the flag immediately so the next start tries dedicated again.
  if (!state.selectedCardId || state.selectedCardId === AUTO_CARD_ID) {
    if (state.skipDedicatedOnce) {
      clearAppliedGraphicsEnv(env);
      const nextState = {
        ...state,
        selectedCardId: AUTO_CARD_ID,
        selectedCardName: null,
        tryingCardId: null,
        tryingCardName: null,
        tryingFromAuto: false,
        tryingStartedAt: null,
        skipDedicatedOnce: false,
      };
      stateStore?.save(nextState);
      return applyCardForThisStart(builtinCard, nextState, {
        revertedOnStartup: false,
        fallbackForThisStart: true,
      });
    }

    const dedicated = pickAutomaticCard(selectableChoices);
    if (!dedicated) {
      clearAppliedGraphicsEnv(env);
      return {
        supported: selectableChoices.length >= 2,
        cards: selectableChoices,
        detectedCards,
        appliedCard: null,
        directives: emptyDirectives(),
        revertedOnStartup: false,
        fallbackForThisStart: false,
        initialSelectedCardId,
        initialSelectedCardName,
        state,
      };
    }

    // Persist trying marker BEFORE applying dedicated-GPU directives so a crash before paint
    // falls back cleanly to built-in for the next start without forgetting Automatic.
    const nextState = {
      ...state,
      selectedCardId: AUTO_CARD_ID,
      selectedCardName: null,
      tryingCardId: dedicated.id,
      tryingCardName: dedicated.shortName,
      tryingFromAuto: true,
      tryingStartedAt: now(),
      skipDedicatedOnce: false,
      fallbackNotice: state.fallbackNotice?.forThisStartOnly ? null : state.fallbackNotice,
    };
    const markerSaved = stateStore ? stateStore.save(nextState) : true;
    if (!markerSaved) {
      clearAppliedGraphicsEnv(env);
      return {
        supported: selectableChoices.length >= 2,
        cards: selectableChoices,
        detectedCards,
        appliedCard: null,
        directives: emptyDirectives(),
        revertedOnStartup: false,
        fallbackForThisStart: false,
        initialSelectedCardId,
        initialSelectedCardName,
        state,
      };
    }
    return applyCardForThisStart(dedicated, nextState, {
      revertedOnStartup: false,
      fallbackForThisStart: false,
    });
  }

  // Guard B: Hand-chosen card no longer present (or system no longer has >=2 distinguishable choices).
  const matched =
    selectableChoices.length >= 2
      ? selectableChoices.find((c) => c.id === state.selectedCardId) || null
      : null;
  if (!matched) {
    clearAppliedGraphicsEnv(env);
    const missingName = state.selectedCardName || "the selected graphics card";
    const nextState = {
      ...defaultGraphicsState(),
      selectedCardId: AUTO_CARD_ID,
      fallbackNotice: {
        cardId: state.selectedCardId,
        cardName: missingName,
        reason: "card_missing",
        forThisStartOnly: false,
        fallbackTargetName: "Automatic",
        shown: false,
        at: now(),
      },
    };
    stateStore?.save(nextState);
    return {
      supported: selectableChoices.length >= 2,
      cards: selectableChoices,
      detectedCards,
      appliedCard: null,
      directives: emptyDirectives(),
      revertedOnStartup: true,
      fallbackForThisStart: false,
      initialSelectedCardId,
      initialSelectedCardName,
      state: nextState,
    };
  }

  // Guard D: Persist "trying card X" BEFORE Chromium launches the GPU process.
  // If we cannot persist the safety marker to disk, refuse to apply GPU overrides so
  // Lens can never get trapped in a black-window loop without a recovery note.
  const nextState = {
    ...state,
    selectedCardId: matched.id,
    selectedCardName: matched.shortName,
    tryingCardId: matched.id,
    tryingCardName: matched.shortName,
    tryingFromAuto: false,
    tryingStartedAt: now(),
    skipDedicatedOnce: false,
  };
  const markerSaved = stateStore ? stateStore.save(nextState) : true;
  if (!markerSaved) {
    clearAppliedGraphicsEnv(env);
    return {
      supported: selectableChoices.length >= 2,
      cards: selectableChoices,
      detectedCards,
      appliedCard: null,
      directives: emptyDirectives(),
      revertedOnStartup: false,
      fallbackForThisStart: false,
      initialSelectedCardId,
      initialSelectedCardName,
      state,
    };
  }

  return applyCardForThisStart(matched, nextState, {
    revertedOnStartup: false,
    fallbackForThisStart: false,
  });
}

function parseNvidiaPmonByGpuForPids(stdout, pids) {
  const pidSet = new Set(pids.map((p) => Number(p)).filter((n) => Number.isInteger(n) && n > 0));
  if (pidSet.size === 0) return null;
  const byGpu = new Map();
  const lines = String(stdout || "").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const cols = trimmed.split(/\s+/);
    if (cols.length < 4) continue;
    const gpuIndex = Number(cols[0]);
    const pid = Number(cols[1]);
    if (!Number.isInteger(gpuIndex) || gpuIndex < 0) continue;
    if (!pidSet.has(pid)) continue;
    const fbMb = Number(cols[3]);
    if (Number.isFinite(fbMb) && fbMb > 0) {
      byGpu.set(gpuIndex, (byGpu.get(gpuIndex) || 0) + fbMb * 1024 * 1024);
    }
  }
  if (byGpu.size === 0) return null;
  const byGpuIndex = Object.fromEntries(byGpu.entries());
  if (byGpu.size > 1) {
    return { ambiguous: true, gpuIndex: null, bytes: null, byGpuIndex };
  }
  const [[gpuIndex, bytes]] = byGpu.entries();
  return { ambiguous: false, gpuIndex, bytes, byGpuIndex };
}

function parseNvidiaPmonMbForPids(stdout, pids) {
  const res = parseNvidiaPmonByGpuForPids(stdout, pids);
  return res && !res.ambiguous ? res.bytes : null;
}

function readLinuxFdinfoVramByPci(pids, fsMod = fs) {
  const byPci = new Map();
  let foundAny = false;
  let hasUnattributed = false;
  const seenClientIds = new Set();
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const fdinfoDir = `/proc/${pid}/fdinfo`;
    let entries = [];
    try {
      entries = fsMod.readdirSync(fdinfoDir);
    } catch {
      continue;
    }
    for (const fd of entries) {
      let text = "";
      try {
        text = fsMod.readFileSync(path.join(fdinfoDir, fd), "utf8");
      } catch {
        continue;
      }
      if (!text.includes("drm-memory-vram:")) continue;
      const memMatch = text.match(/^drm-memory-vram:\s*(\d+)\s*(KiB|MiB|GiB|B)?/im);
      if (!memMatch) continue;
      const val = Number(memMatch[1]);
      const unit = (memMatch[2] || "KiB").toLowerCase();
      if (!Number.isFinite(val) || val <= 0) continue;
      const mult =
        unit === "gib"
          ? 1024 * 1024 * 1024
          : unit === "mib"
            ? 1024 * 1024
            : unit === "kib"
              ? 1024
              : 1;
      const bytes = val * mult;
      foundAny = true;
      const pdevMatch = text.match(/^drm-pdev:\s*(\S+)/im);
      const pciBusId = pdevMatch ? normalizePciBusId(pdevMatch[1]) : "";
      if (!pciBusId) {
        hasUnattributed = true;
        continue;
      }
      const clientMatch = text.match(/^drm-client-id:\s*(\S+)/im);
      const dedupeKey = clientMatch ? `${pid}:${pciBusId}:${clientMatch[1]}` : `${pid}:${pciBusId}:${fd}`;
      if (seenClientIds.has(dedupeKey)) continue;
      seenClientIds.add(dedupeKey);
      byPci.set(pciBusId, (byPci.get(pciBusId) || 0) + bytes);
    }
  }
  if (!foundAny) return null;
  const byPciBusId = Object.fromEntries(byPci.entries());
  if (hasUnattributed || byPci.size !== 1) {
    return { ambiguous: true, pciBusId: null, bytes: null, byPciBusId };
  }
  const [[pciBusId, bytes]] = byPci.entries();
  return { ambiguous: false, pciBusId, bytes, byPciBusId };
}

function readLinuxFdinfoVramBytes(pids, fsMod = fs) {
  const res = readLinuxFdinfoVramByPci(pids, fsMod);
  return res && !res.ambiguous ? res.bytes : null;
}

function isSoftwareRendererString(rawRenderer) {
  const lower = String(rawRenderer || "").trim().toLowerCase();
  if (!lower) return false;
  return (
    lower.includes("swiftshader") ||
    lower.includes("llvmpipe") ||
    lower.includes("softpipe") ||
    lower.includes("basic render driver")
  );
}

function extractModelToken(raw) {
  const m = String(raw || "")
    .toLowerCase()
    .match(/\b(?:rtx|gtx|rx|quadro|tesla|arc)\s*[a-z]?\d{3,4}(?:\s*(?:ti|super|xt|xtx|m))?\b/);
  return m ? m[0].replace(/\s+/g, " ").trim() : "";
}

function parseRendererSignal(rawRenderer) {
  const trimmed = String(rawRenderer || "").trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (isSoftwareRendererString(lower)) return null;

  let vendor = "";
  if (
    lower.includes("nvidia") ||
    lower.includes("geforce") ||
    lower.includes("quadro") ||
    /\brtx\b/.test(lower) ||
    /\bgtx\b/.test(lower)
  ) {
    vendor = VENDOR_NVIDIA;
  } else if (
    lower.includes("amd") ||
    lower.includes("radeon") ||
    lower.includes("radeonsi") ||
    lower.includes("radv") ||
    /\bati\b/.test(lower)
  ) {
    vendor = VENDOR_AMD;
  } else if (
    lower.includes("intel") ||
    lower.includes("iris") ||
    lower.includes("uhd graphics") ||
    lower.includes("hd graphics") ||
    /\barc\b/.test(lower)
  ) {
    vendor = VENDOR_INTEL;
  }
  if (!vendor) return null;
  return {
    vendor,
    device: "",
    renderer: lower,
    raw: trimmed,
    modelToken: extractModelToken(lower),
    source: "renderer",
  };
}

function cardContradictsRendererModel(card, signal) {
  if (!card || !signal || !signal.modelToken) return false;
  const cardToken = extractModelToken(card.name || card.shortName || "");
  return Boolean(cardToken && cardToken !== signal.modelToken);
}

function matchCardFromRendererSignal(signal, cards) {
  if (!signal || !signal.vendor || !Array.isArray(cards) || cards.length === 0) return null;
  const sameVendor = cards.filter((c) => c.vendor === signal.vendor);
  if (sameVendor.length === 0) return null;

  const genericNames = new Set([
    "amd radeon",
    "amd radeon graphics",
    "intel graphics",
    "nvidia graphics",
    "graphics card",
  ]);
  const specificNameMatches = sameVendor
    .map((c) => {
      const candidate = String(c.name || "").trim().toLowerCase();
      if (candidate.length < 6 || genericNames.has(candidate)) return null;
      return signal.renderer.includes(candidate) ? { card: c, len: candidate.length } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.len - a.len);

  if (specificNameMatches.length === 1) {
    return specificNameMatches[0].card;
  }
  if (
    specificNameMatches.length > 1 &&
    specificNameMatches[0].len > specificNameMatches[1].len
  ) {
    return specificNameMatches[0].card;
  }

  if (signal.modelToken) {
    const tokenMatches = sameVendor.filter(
      (c) => extractModelToken(c.name || c.shortName || "") === signal.modelToken,
    );
    if (tokenMatches.length === 1) return tokenMatches[0];
  }

  const compatible = sameVendor.filter((c) => !cardContradictsRendererModel(c, signal));
  if (compatible.length === 1 && sameVendor.length === 1) {
    return compatible[0];
  }
  return null;
}

function readLinuxGpuOpenDeviceFiles(pids, fsMod = fs) {
  if (typeof fsMod?.readdirSync !== "function" || typeof fsMod?.readlinkSync !== "function") {
    return null;
  }
  const nvidiaIndices = new Set();
  const renderNodes = new Set();

  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const fdDir = `/proc/${pid}/fd`;
    let entries = [];
    try {
      entries = fsMod.readdirSync(fdDir);
    } catch {
      continue;
    }
    for (const fd of entries) {
      let target = "";
      try {
        target = String(fsMod.readlinkSync(path.join(fdDir, fd)) || "").trim();
      } catch {
        continue;
      }
      if (!target) continue;
      // Only concrete per-adapter device nodes count as evidence; ignore generic control
      // handles (/dev/nvidiactl, /dev/nvidia-modeset, /dev/nvidia-uvm).
      const nvMatch = target.match(/^\/dev\/nvidia(\d+)$/);
      if (nvMatch) {
        nvidiaIndices.add(Number(nvMatch[1]));
        continue;
      }
      const renderMatch = target.match(/^\/dev\/dri\/(renderD\d+)$/);
      if (renderMatch) {
        renderNodes.add(renderMatch[1]);
      }
    }
  }

  if (nvidiaIndices.size === 0 && renderNodes.size === 0) {
    return null;
  }
  return {
    nvidiaIndices: Array.from(nvidiaIndices).sort((a, b) => a - b),
    renderNodes: Array.from(renderNodes).sort(),
  };
}

function inferActiveCardFromOpenDeviceFiles(openFiles, cards) {
  if (!openFiles || !Array.isArray(cards) || cards.length === 0) {
    return { card: null, ambiguous: false };
  }
  const matchedById = new Map();
  let unresolvedHandle = false;

  for (const idx of openFiles.nvidiaIndices || []) {
    const matches = cards.filter(
      (c) => c.vendor === VENDOR_NVIDIA && Number.isInteger(c.nvidiaIndex) && c.nvidiaIndex === idx,
    );
    if (matches.length === 1) {
      matchedById.set(matches[0].id, matches[0]);
    } else {
      unresolvedHandle = true;
    }
  }

  for (const node of openFiles.renderNodes || []) {
    const matches = cards.filter((c) => c.renderNode === node);
    if (matches.length === 1) {
      matchedById.set(matches[0].id, matches[0]);
    } else {
      unresolvedHandle = true;
    }
  }

  if (unresolvedHandle || matchedById.size > 1) {
    return { card: null, ambiguous: true };
  }
  if (matchedById.size === 1) {
    const [card] = matchedById.values();
    return { card, ambiguous: false };
  }
  return { card: null, ambiguous: false };
}

function extractGpuInfoActiveSignal(
  gpuInfo,
  { platform = process.platform, webglRenderer = null } = {},
) {
  // 1. Renderer string (WebGL UNMASKED_RENDERER or Chromium glRenderer) is the primary source
  //    across platforms because Linux X11 PRIME offload keeps gpuDevice[].active on the display GPU.
  const webglSignal = parseRendererSignal(webglRenderer);
  if (webglSignal) return webglSignal;

  if (!gpuInfo || typeof gpuInfo !== "object") return null;
  const glSignal = parseRendererSignal(gpuInfo.auxAttributes?.glRenderer);
  if (glSignal) return glSignal;

  // On Linux, app.getGPUInfo('basic') marks the X11 display card active even when Chromium renders
  // on a PRIME-offloaded card, so do not use gpuDevice[].active as active-render-card truth there.
  if (platform === "linux") {
    return null;
  }

  const devices = Array.isArray(gpuInfo.gpuDevice) ? gpuInfo.gpuDevice : [];
  const activeDevs = devices.filter(
    (d) => d && d.active === true && Number.isInteger(d.vendorId) && Number.isInteger(d.deviceId),
  );
  if (activeDevs.length === 1) {
    const activeDev = activeDevs[0];
    return {
      vendor: `0x${activeDev.vendorId.toString(16).padStart(4, "0")}`,
      device: `0x${activeDev.deviceId.toString(16).padStart(4, "0")}`,
      renderer: "",
      raw: "",
      modelToken: "",
      source: "gpu_device_active",
    };
  }
  if (activeDevs.length > 1) {
    return { ambiguous: true, source: "gpu_device_active" };
  }
  return null;
}

function cardMatchesGpuSignal(card, signal) {
  if (!card || !signal || signal.ambiguous || !signal.vendor) return true;
  if (card.vendor && card.vendor !== signal.vendor) return false;
  if (signal.device && card.device && card.device !== signal.device) return false;
  if (cardContradictsRendererModel(card, signal)) return false;
  return true;
}

function inferActiveCardFromGpuInfo(
  gpuInfo,
  cards,
  { platform = process.platform, webglRenderer = null } = {},
) {
  if (!Array.isArray(cards) || cards.length === 0) {
    return null;
  }
  const signal = extractGpuInfoActiveSignal(gpuInfo, { platform, webglRenderer });
  if (!signal || signal.ambiguous) return null;

  if (signal.source === "renderer") {
    return matchCardFromRendererSignal(signal, cards);
  }

  if (signal.vendor && signal.device) {
    const exact = cards.filter((c) => c.vendor === signal.vendor && c.device === signal.device);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) return null;
    // Never map an explicit active vendor/device pair onto a card with a different known device ID.
    const sameVendorUnknownDevice = cards.filter((c) => c.vendor === signal.vendor && !c.device);
    const sameVendorContradictory = cards.some(
      (c) => c.vendor === signal.vendor && c.device && c.device !== signal.device,
    );
    if (!sameVendorContradictory && sameVendorUnknownDevice.length === 1) {
      return sameVendorUnknownDevice[0];
    }
    return null;
  }
  return null;
}

function isConfirmedAdapterMismatch(
  triedChoice,
  evidence,
  detectedCards,
  { platform = process.platform } = {},
) {
  if (!triedChoice || !evidence) return false;
  const allowedIds = new Set(
    Array.isArray(triedChoice.matchedCardIds) && triedChoice.matchedCardIds.length > 0
      ? triedChoice.matchedCardIds
      : [triedChoice.id],
  );
  const allowedCards = (Array.isArray(detectedCards) ? detectedCards : []).filter((c) =>
    allowedIds.has(c.id),
  );
  const comparisonCards = allowedCards.length > 0 ? allowedCards : [triedChoice];

  const signal =
    evidence.activeSignal !== undefined
      ? evidence.activeSignal
      : extractGpuInfoActiveSignal(evidence.gpuInfo, {
          platform,
          webglRenderer: evidence.webglRenderer || null,
        });
  if (signal && !signal.ambiguous && signal.vendor) {
    if (signal.device) {
      const matchesAllowed = comparisonCards.some(
        (c) => c.vendor === signal.vendor && (!c.device || c.device === signal.device),
      );
      if (!matchesAllowed) return true;
    } else {
      const matchesVendorAndModel = comparisonCards.some(
        (c) => c.vendor === signal.vendor && !cardContradictsRendererModel(c, signal),
      );
      if (!matchesVendorAndModel) return true;
    }
  }

  if (evidence.activeCard) {
    return !allowedIds.has(evidence.activeCard.id);
  }
  return false;
}

/**
 * Runtime controller wired in `electron/main.cjs` after `prepareStartupGraphicsSelection`.
 */
function createGraphicsController({
  stateStore,
  startupResult,
  platform = process.platform,
  canSelfRestart = true,
  getGPUFeatureStatus = () => ({}),
  getGPUInfo = async () => null,
  getAppMetrics = () => [],
  execFileFn = defaultExecFile,
  fsMod = fs,
  now = Date.now,
  onStatusChange = null,
} = {}) {
  const startedAtMs = now();
  let state = startupResult ? sanitizeGraphicsState(startupResult.state) : stateStore.load();
  const cards = Array.isArray(startupResult?.cards) ? startupResult.cards : [];
  const detectedCards = Array.isArray(startupResult?.detectedCards)
    ? startupResult.detectedCards
    : cards;
  const appliedCard = startupResult?.appliedCard || null;
  const fallbackForThisStart = Boolean(startupResult?.fallbackForThisStart);
  const revertedOnStartup = Boolean(startupResult?.revertedOnStartup);
  const initialSelectedCardId = startupResult?.initialSelectedCardId || state.selectedCardId;
  const initialSelectedCardName =
    startupResult && "initialSelectedCardName" in startupResult
      ? startupResult.initialSelectedCardName
      : state.selectedCardName;
  let pendingTrial = state.tryingCardId
    ? {
        id: state.tryingCardId,
        name: state.tryingCardName || appliedCard?.shortName || state.selectedCardName || null,
        fromAuto: state.tryingFromAuto === true || state.selectedCardId === AUTO_CARD_ID,
      }
    : null;
  let startupGpuCrashes = 0;
  let firstPaintPromise = null;
  let softwareDetected = false;
  let revertedOnCrash = false;
  let reportedWebglRenderer = null;
  let startupLogged = false;

  function emitChange() {
    if (typeof onStatusChange === "function") {
      try {
        onStatusChange(getSyncSnapshot());
      } catch {
        // ignore listener failures
      }
    }
  }

  function revertToAutomatic(reason, cardId = null, cardName = null) {
    const targetId = cardId || state.tryingCardId || appliedCard?.id || state.selectedCardId;
    if (!targetId || targetId === AUTO_CARD_ID) return false;
    const failedChoice =
      cards.find((c) => c.id === targetId) ||
      detectedCards.find((c) => c.id === targetId) ||
      appliedCard ||
      null;
    const targetName =
      cardName ||
      state.tryingCardName ||
      appliedCard?.shortName ||
      state.selectedCardName ||
      failedChoice?.shortName ||
      "the selected graphics card";
    const builtinCard = pickBuiltinCard(cards);
    const builtinName = builtinCard?.shortName || "the built-in graphics";
    const isAutomaticFallback =
      state.selectedCardId === AUTO_CARD_ID || state.tryingFromAuto === true;
    const fallbackCard =
      failedChoice && !failedChoice.integrated && builtinCard ? builtinCard : null;
    const nextState = isAutomaticFallback
      ? {
          ...defaultGraphicsState(),
          selectedCardId: AUTO_CARD_ID,
          skipDedicatedOnce: true,
          fallbackNotice: {
            cardId: targetId,
            cardName: targetName,
            reason,
            forThisStartOnly: true,
            fallbackTargetName: builtinName,
            shown: false,
            at: now(),
          },
        }
      : {
          ...defaultGraphicsState(),
          selectedCardId: fallbackCard ? fallbackCard.id : AUTO_CARD_ID,
          selectedCardName: fallbackCard ? fallbackCard.shortName : null,
          skipDedicatedOnce: !fallbackCard,
          fallbackNotice: {
            cardId: targetId,
            cardName: targetName,
            reason,
            forThisStartOnly: false,
            fallbackTargetName: fallbackCard ? fallbackCard.shortName : "Automatic",
            shown: false,
            at: now(),
          },
        };
    if (!stateStore.save(nextState)) {
      return false;
    }
    state = nextState;
    pendingTrial = null;
    emitChange();
    return true;
  }

  async function readGpuProcessPids() {
    const metrics = typeof getAppMetrics === "function" ? getAppMetrics() : [];
    const gpuPids = [];
    const allPids = [];
    for (const m of Array.isArray(metrics) ? metrics : []) {
      if (!m || !Number.isInteger(m.pid) || m.pid <= 0) continue;
      allPids.push(m.pid);
      if (String(m.type || "").toUpperCase() === "GPU") {
        gpuPids.push(m.pid);
      }
    }
    return gpuPids.length > 0 ? gpuPids : allPids;
  }

  async function readLinuxNvidiaVramByGpu(pids) {
    return new Promise((resolve) => {
      execFileFn(
        "nvidia-smi",
        ["pmon", "-c", "1", "-s", "m"],
        { timeout: DEFAULT_PROBE_TIMEOUT_MS, encoding: "utf8" },
        (err, stdout) => {
          if (err) {
            resolve(null);
            return;
          }
          resolve(parseNvidiaPmonByGpuForPids(stdout, pids));
        },
      );
    });
  }

  async function resolveActiveEvidence() {
    let gpuInfo = null;
    try {
      gpuInfo = await getGPUInfo("basic");
    } catch {
      gpuInfo = null;
    }

    const activeSignal = extractGpuInfoActiveSignal(gpuInfo, {
      platform,
      webglRenderer: reportedWebglRenderer,
    });
    const signalCard = inferActiveCardFromGpuInfo(gpuInfo, detectedCards, {
      platform,
      webglRenderer: reportedWebglRenderer,
    });

    const vramSources = [];
    let nvidiaPmonAmbiguous = false;
    let fdinfoAmbiguous = false;
    let openDeviceRes = { card: null, ambiguous: false };

    if (platform === "linux") {
      const pids = await readGpuProcessPids();
      if (pids.length > 0) {
        const hasNvidia = detectedCards.some((c) => c.vendor === VENDOR_NVIDIA);
        if (hasNvidia) {
          const pmon = await readLinuxNvidiaVramByGpu(pids);
          if (pmon) {
            if (pmon.ambiguous) {
              nvidiaPmonAmbiguous = true;
            } else {
              const nvMatches = detectedCards.filter(
                (c) =>
                  c.vendor === VENDOR_NVIDIA &&
                  Number.isInteger(c.nvidiaIndex) &&
                  c.nvidiaIndex === pmon.gpuIndex,
              );
              if (nvMatches.length === 1) {
                vramSources.push({ card: nvMatches[0], bytes: pmon.bytes, kind: "nvidia_pmon" });
              } else {
                nvidiaPmonAmbiguous = true;
              }
            }
          }
        }
        const fdRes = readLinuxFdinfoVramByPci(pids, fsMod);
        if (fdRes) {
          if (fdRes.ambiguous) {
            fdinfoAmbiguous = true;
          } else {
            const fdMatches = detectedCards.filter(
              (c) => c.pciBusId && c.pciBusId === fdRes.pciBusId,
            );
            if (fdMatches.length === 1) {
              vramSources.push({ card: fdMatches[0], bytes: fdRes.bytes, kind: "drm_fdinfo" });
            } else {
              fdinfoAmbiguous = true;
            }
          }
        }
        const openFiles = readLinuxGpuOpenDeviceFiles(pids, fsMod);
        if (openFiles) {
          openDeviceRes = inferActiveCardFromOpenDeviceFiles(openFiles, detectedCards);
        }
      }
    }

    const distinctVramCardIds = new Set(vramSources.map((s) => s.card.id));
    const vramAmbiguous =
      nvidiaPmonAmbiguous || fdinfoAmbiguous || distinctVramCardIds.size > 1;

    // Resolution priority:
    // 1. Renderer string (WebGL UNMASKED_RENDERER or glRenderer)
    // 2. Linux GPU process evidence (VRAM via nvidia-smi pmon / fdinfo, then open /proc/<pid>/fd device files)
    // 3. Non-Linux gpuDevice[].active signal
    // When no source identifies a card, activeCard stays null (never guessed and never a mismatch).
    let activeCard = null;
    if (signalCard) {
      activeCard = signalCard;
    } else if (
      !vramAmbiguous &&
      vramSources.length === 1 &&
      cardMatchesGpuSignal(vramSources[0].card, activeSignal)
    ) {
      activeCard = vramSources[0].card;
    } else if (
      platform === "linux" &&
      !vramAmbiguous &&
      !openDeviceRes.ambiguous &&
      openDeviceRes.card &&
      cardMatchesGpuSignal(openDeviceRes.card, activeSignal)
    ) {
      activeCard = openDeviceRes.card;
    }

    let vramBytesUsed = null;
    let vramLabel = null;
    if (activeCard) {
      const matchingVram = vramSources.filter((s) => s.card.id === activeCard.id);
      const sourceAmbiguous =
        activeCard.vendor === VENDOR_NVIDIA ? nvidiaPmonAmbiguous : fdinfoAmbiguous;
      if (!sourceAmbiguous && matchingVram.length === 1) {
        vramBytesUsed = matchingVram[0].bytes;
        if (activeCard.vramBytes) {
          vramLabel = formatMemoryUsage(vramBytesUsed, activeCard.vramBytes);
        }
      }
    }

    return {
      gpuInfo,
      webglRenderer: reportedWebglRenderer,
      activeSignal,
      activeCard,
      vramBytesUsed,
      vramLabel,
      vramAmbiguous,
    };
  }

  async function runVerifyFirstPaint() {
    const featureStatus = getGPUFeatureStatus() || {};
    const softwareRenderer = isSoftwareRendererString(reportedWebglRenderer);
    const software = isSoftwareCompositingStatus(featureStatus) || softwareRenderer;
    const hardwareOk = !softwareRenderer && isHardwareCompositingEnabled(featureStatus);
    softwareDetected = software;

    const triedId = state.tryingCardId || pendingTrial?.id || null;
    const triedName = state.tryingCardName || pendingTrial?.name || null;
    if (!triedId) {
      return { checked: true, reverted: false, software, hardwareOk, mismatch: false };
    }

    if (software || !hardwareOk) {
      const reverted = revertToAutomatic(
        software ? "software_compositing" : "compositing_unavailable",
        triedId,
        triedName,
      );
      return { checked: true, reverted, software, hardwareOk, mismatch: false };
    }

    const evidence = await resolveActiveEvidence();
    // Re-check in case a startup crash or user selection already resolved the trial while probing.
    if ((state.tryingCardId || pendingTrial?.id || null) !== triedId) {
      return { checked: true, reverted: false, software: false, hardwareOk: true, mismatch: false };
    }

    const triedChoice = cards.find((c) => c.id === triedId) || appliedCard;
    if (isConfirmedAdapterMismatch(triedChoice, evidence, detectedCards, { platform })) {
      const reverted = revertToAutomatic("active_adapter_mismatch", triedId, triedName);
      return {
        checked: true,
        reverted,
        software: false,
        hardwareOk: true,
        mismatch: true,
        activeCardId: evidence.activeCard?.id || null,
      };
    }

    // Workbench painted with hardware compositing enabled and no confirmed adapter mismatch.
    if (state.tryingCardId) {
      const nextState = {
        ...state,
        tryingCardId: null,
        tryingCardName: null,
        tryingFromAuto: false,
        tryingStartedAt: null,
      };
      if (!stateStore.save(nextState)) {
        return {
          checked: true,
          reverted: false,
          saveFailed: true,
          software: false,
          hardwareOk: true,
          mismatch: false,
          activeCardId: evidence.activeCard?.id || null,
        };
      }
      state = nextState;
      emitChange();
    }
    pendingTrial = null;
    return {
      checked: true,
      reverted: false,
      software: false,
      hardwareOk: true,
      mismatch: false,
      activeCardId: evidence.activeCard?.id || null,
    };
  }

  /**
   * Called after the main workbench window reports its first painted frame.
   * Clears the "trying" marker only when hardware compositing is active and no confirmed
   * active-adapter mismatch is detected; otherwise reverts to Automatic.
   */
  function verifyFirstPaint(options = {}) {
    if (typeof options?.renderer === "string" && options.renderer.trim()) {
      reportedWebglRenderer = options.renderer.trim();
    }
    if (firstPaintPromise) return firstPaintPromise;
    firstPaintPromise = runVerifyFirstPaint();
    return firstPaintPromise;
  }

  /**
   * Called whenever Chromium's GPU process exits unexpectedly (`onGpuGone`).
   * External kills (`killed`, `oom`, SIGTERM/SIGKILL) never count against the card.
   * Real crashes count toward the 2-crash startup threshold so a faulty card falls back
   * cleanly without locking Lens in a black window.
   */
  function noteGpuCrash({
    reason = null,
    exitCode = null,
    crashesInWindow = null,
    recentCrashTimestamps = null,
  } = {}) {
    if (reason === "clean-exit") {
      return { reverted: false };
    }
    if (isExternalGpuTermination(reason, exitCode, { platform })) {
      // Clear any pre-paint trial marker on disk so an unpainted recovery restart does not
      // trigger Guard A and drop the chosen card. Keep pendingTrial in memory so same-process
      // first paint verification and any subsequent real crash remain protected.
      if (state.tryingCardId) {
        const cleared = {
          ...state,
          tryingCardId: null,
          tryingCardName: null,
          tryingFromAuto: false,
          tryingStartedAt: null,
        };
        if (stateStore.save(cleared)) {
          state = cleared;
        }
      }
      return { reverted: false, ignored: true, externalTermination: true };
    }
    const activeChoiceId =
      state.tryingCardId || pendingTrial?.id || (appliedCard ? appliedCard.id : null);
    if (!activeChoiceId || activeChoiceId === AUTO_CARD_ID) {
      return { reverted: false };
    }
    const at = now();
    const withinStartup =
      Boolean(state.tryingCardId || pendingTrial) || at - startedAtMs <= STARTUP_CRASH_WINDOW_MS;
    if (!withinStartup) {
      return { reverted: false };
    }
    // Re-arm the pre-paint trial marker if a real GPU crash follows an earlier external kill
    // before first paint, preserving Guard A incomplete-start protection.
    if (!firstPaintPromise && !state.tryingCardId && pendingTrial) {
      const rearmed = {
        ...state,
        tryingCardId: pendingTrial.id,
        tryingCardName: pendingTrial.name,
        tryingFromAuto: pendingTrial.fromAuto,
        tryingStartedAt: at,
      };
      if (stateStore.save(rearmed)) {
        state = rearmed;
      }
    }
    startupGpuCrashes += 1;
    let effectiveCount = startupGpuCrashes;
    if (Array.isArray(recentCrashTimestamps)) {
      const recentValid = recentCrashTimestamps.filter(
        (t) => typeof t === "number" && Number.isFinite(t) && t <= at && at - t <= STARTUP_CRASH_WINDOW_MS,
      ).length;
      effectiveCount = Math.max(effectiveCount, recentValid + 1);
    }
    if (typeof crashesInWindow === "number" && Number.isFinite(crashesInWindow)) {
      effectiveCount = Math.max(effectiveCount, crashesInWindow);
    }
    if (effectiveCount >= STARTUP_CRASH_THRESHOLD) {
      const reverted = revertToAutomatic("startup_gpu_crash", activeChoiceId);
      if (reverted) revertedOnCrash = true;
      return { reverted, crashes: effectiveCount };
    }
    return { reverted: false, crashes: effectiveCount };
  }

  function didRevertOnCrash() {
    return revertedOnCrash;
  }

  function setSelectedCard(cardId) {
    const requested = typeof cardId === "string" ? cardId.trim() : "";
    let nextState;
    if (!requested || requested === AUTO_CARD_ID) {
      nextState = {
        ...state,
        selectedCardId: AUTO_CARD_ID,
        selectedCardName: null,
        tryingCardId: null,
        tryingCardName: null,
        tryingFromAuto: false,
        tryingStartedAt: null,
        skipDedicatedOnce: false,
        fallbackNotice: null,
      };
    } else {
      const matched = cards.find((c) => c.id === requested);
      if (!matched) {
        return { ...getSyncSnapshot(), ok: false, error: "unknown_card" };
      }
      nextState = {
        ...state,
        selectedCardId: matched.id,
        selectedCardName: matched.shortName,
        tryingCardId: null,
        tryingCardName: null,
        tryingFromAuto: false,
        tryingStartedAt: null,
        skipDedicatedOnce: false,
        fallbackNotice: null,
      };
    }
    if (!stateStore.save(nextState)) {
      return { ...getSyncSnapshot(), ok: false, error: "save_failed" };
    }
    state = nextState;
    pendingTrial = null;
    emitChange();
    return { ...getSyncSnapshot(), ok: true, error: null };
  }

  function acknowledgeFallbackNotice() {
    if (!state.fallbackNotice || state.fallbackNotice.shown) return false;
    const nextState = {
      ...state,
      fallbackNotice: { ...state.fallbackNotice, shown: true },
    };
    if (!stateStore.save(nextState)) return false;
    state = nextState;
    return true;
  }

  function getSyncSnapshot() {
    const appliedId = appliedCard ? appliedCard.id : AUTO_CARD_ID;
    const effectiveTargetId =
      state.selectedCardId === AUTO_CARD_ID
        ? pickAutomaticCard(cards)?.id || AUTO_CARD_ID
        : state.selectedCardId;
    const restartRequired =
      appliedCard === null && state.selectedCardId === AUTO_CARD_ID
        ? false
        : effectiveTargetId !== appliedId;
    return {
      supported: platform !== "darwin" && cards.length >= 2,
      canSelfRestart: Boolean(canSelfRestart),
      selectedCardId: state.selectedCardId,
      appliedCardId: appliedId,
      restartRequired,
      softwareRendering: softwareDetected,
      cards: cards.map((c) => ({
        id: c.id,
        label: c.label,
        shortName: c.shortName,
        integrated: c.integrated,
        vramBytes: c.vramBytes,
      })),
      fallbackNotice: state.fallbackNotice
        ? {
            cardId: state.fallbackNotice.cardId || "",
            cardName: state.fallbackNotice.cardName,
            message: formatFallbackMessage(state.fallbackNotice.cardName, {
              forThisStartOnly: state.fallbackNotice.forThisStartOnly === true,
              fallbackTargetName: state.fallbackNotice.fallbackTargetName || null,
            }),
            reason: state.fallbackNotice.reason,
            forThisStartOnly: state.fallbackNotice.forThisStartOnly === true,
            shown: state.fallbackNotice.shown,
          }
        : null,
    };
  }

  function buildStartupLogEntry(status, verifyRes = null) {
    const chosenId = initialSelectedCardId || AUTO_CARD_ID;
    const chosenName =
      chosenId === AUTO_CARD_ID
        ? "Automatic"
        : initialSelectedCardName ||
          cards.find((c) => c.id === chosenId)?.shortName ||
          detectedCards.find((c) => c.id === chosenId)?.shortName ||
          chosenId;
    const expectedChoice =
      chosenId === AUTO_CARD_ID
        ? pickAutomaticCard(cards) || pickBuiltinCard(cards) || null
        : cards.find((c) => c.id === chosenId) || appliedCard || null;
    const targetName = appliedCard ? appliedCard.shortName : expectedChoice?.shortName || "Automatic";
    const activeName = status.softwareRendering
      ? "Software rendering"
      : status.activeCardName || "Unknown";

    const expectedAllowedIds = new Set(
      expectedChoice
        ? Array.isArray(expectedChoice.matchedCardIds) && expectedChoice.matchedCardIds.length > 0
          ? expectedChoice.matchedCardIds
          : [expectedChoice.id]
        : [],
    );

    let differs = false;
    let reason = null;
    if (verifyRes?.reverted) {
      differs = true;
      reason = state.fallbackNotice?.reason || "fallback";
    } else if (revertedOnStartup || fallbackForThisStart) {
      differs = true;
      reason = state.fallbackNotice?.reason || "fallback_for_this_start";
    } else if (status.softwareRendering) {
      differs = true;
      reason = "software_compositing";
    } else if (expectedAllowedIds.size > 0) {
      if (!status.activeCardId) {
        differs = true;
        reason = "active_card_unknown";
      } else if (!expectedAllowedIds.has(status.activeCardId)) {
        differs = true;
        reason = "active_adapter_mismatch";
      }
    }

    const summary = differs
      ? `Graphics at start: chosen ${chosenName}, using ${activeName} (reason: ${reason})`
      : `Graphics at start: chosen ${chosenName}, using ${activeName}`;

    return {
      event: "lens.graphics.startup",
      summary,
      level: differs ? "warn" : "info",
      component: "lens.electron",
      outcome: differs ? "differs" : "ok",
      data: {
        chosenCardId: chosenId,
        chosenCardName: chosenName,
        targetCardId: appliedCard?.id || null,
        targetCardName: targetName,
        activeCardId: status.activeCardId || null,
        activeCardName: activeName,
        softwareRendering: Boolean(status.softwareRendering),
        differs,
        reason,
      },
    };
  }

  function consumeStartupLogOnce() {
    if (startupLogged) return false;
    startupLogged = true;
    return true;
  }

  async function getStatus() {
    const snap = getSyncSnapshot();
    const featureStatus = getGPUFeatureStatus() || {};
    const software = isSoftwareCompositingStatus(featureStatus);
    softwareDetected = software;

    let activeCard = null;
    let vramBytesUsed = null;
    let vramLabel = null;

    if (!software && detectedCards.length > 0) {
      const evidence = await resolveActiveEvidence();
      activeCard = evidence.activeCard;
      vramBytesUsed = evidence.vramBytesUsed;
      vramLabel = evidence.vramLabel;
    }

    return {
      ...snap,
      softwareRendering: software,
      activeCardId: activeCard ? activeCard.id : null,
      activeCardIntegrated: activeCard ? Boolean(activeCard.integrated) : null,
      activeCardName: activeCard ? activeCard.shortName : null,
      vramUsedBytes: vramBytesUsed,
      vramTotalBytes: activeCard?.vramBytes || null,
      vramLabel,
    };
  }

  return {
    verifyFirstPaint,
    noteGpuCrash,
    didRevertOnCrash,
    setSelectedCard,
    acknowledgeFallbackNotice,
    buildStartupLogEntry,
    consumeStartupLogOnce,
    getSyncSnapshot,
    getStatus,
  };
}

async function handleGraphicsSetCard(graphicsController, cardId) {
  const safeId = typeof cardId === "string" ? cardId.trim() : AUTO_CARD_ID;
  const setResult = graphicsController.setSelectedCard(safeId);
  const status = await graphicsController.getStatus();
  if (!setResult || setResult.ok === false || setResult.error) {
    return { ...status, ok: false, error: setResult?.error || "save_failed" };
  }
  return { ...status, ok: true, error: null };
}

async function handleGraphicsPainted(graphicsController, { renderer = null, tellLogs } = {}) {
  const verifyRes = await graphicsController.verifyFirstPaint({ renderer });
  if (typeof tellLogs === "function") {
    if (verifyRes.reverted) {
      const notice = graphicsController.getSyncSnapshot().fallbackNotice;
      tellLogs({
        event: "lens.graphics.fallback",
        summary: notice?.message || "Switched graphics card after startup fallback",
        level: "warn",
        component: "lens.electron",
        outcome: "fallback",
        data: { reason: notice?.reason || "fallback" },
      });
    }
    if (
      typeof graphicsController.consumeStartupLogOnce === "function" &&
      typeof graphicsController.buildStartupLogEntry === "function" &&
      graphicsController.consumeStartupLogOnce()
    ) {
      try {
        const status = await graphicsController.getStatus();
        tellLogs(graphicsController.buildStartupLogEntry(status, verifyRes));
      } catch {
        // never fail first-paint IPC on startup logging
      }
    }
  }
  return verifyRes;
}

module.exports = {
  AUTO_CARD_ID,
  DEFAULT_LINUX_VULKAN_ICD_DIRS,
  GRAPHICS_STATE_FILE,
  LENS_GRAPHICS_ENV_APPLIED,
  LENS_GRAPHICS_ENV_SNAPSHOT,
  LINUX_VULKAN_ENABLE_FEATURES,
  STARTUP_CRASH_THRESHOLD,
  STARTUP_CRASH_WINDOW_MS,
  VENDOR_AMD,
  VENDOR_INTEL,
  VENDOR_NVIDIA,
  applyChromiumSwitches,
  buildSelectableChoices,
  captureGraphicsEnvSnapshot,
  clearAppliedGraphicsEnv,
  computeLaunchDirectives,
  createGraphicsController,
  createGraphicsStateStore,
  detectCanSelfRestart,
  detectGraphicsCards,
  detectLinuxGraphicsCards,
  findLinuxVulkanIcdPath,
  formatCardChoiceLabel,
  formatFallbackMessage,
  formatGigabytes,
  formatMemoryUsage,
  handleGraphicsPainted,
  handleGraphicsSetCard,
  inferActiveCardFromGpuInfo,
  inferActiveCardFromOpenDeviceFiles,
  isConfirmedAdapterMismatch,
  isExternalGpuTermination,
  isHardwareCompositingEnabled,
  isSafeGpuLauncherPath,
  isSoftwareCompositingStatus,
  matchCardFromRendererSignal,
  mergeChromiumFeatures,
  normalizePciBusId,
  parseNvidiaPmonByGpuForPids,
  parseNvidiaPmonMbForPids,
  parseNvidiaSmiGpus,
  parseRendererSignal,
  parseWindowsVideoControllers,
  pickAutomaticCard,
  pickBuiltinCard,
  prepareStartupGraphicsSelection,
  readLinuxFdinfoVramByPci,
  readLinuxFdinfoVramBytes,
  readLinuxGpuOpenDeviceFiles,
  stripManagedGraphicsEnv,
};
