"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AUTO_CARD_ID,
  LENS_GRAPHICS_ENV_APPLIED,
  LENS_GRAPHICS_ENV_SNAPSHOT,
  VENDOR_AMD,
  VENDOR_INTEL,
  VENDOR_NVIDIA,
  buildSelectableChoices,
  clearAppliedGraphicsEnv,
  computeLaunchDirectives,
  createGraphicsController,
  createGraphicsStateStore,
  detectCanSelfRestart,
  detectLinuxGraphicsCards,
  findLinuxVulkanIcdPath,
  formatFallbackMessage,
  formatMemoryUsage,
  handleGraphicsPainted,
  handleGraphicsSetCard,
  mergeChromiumFeatures,
  parseNvidiaPmonByGpuForPids,
  parseNvidiaPmonMbForPids,
  parseNvidiaSmiGpus,
  parseWindowsVideoControllers,
  pickAutomaticCard,
  prepareStartupGraphicsSelection,
  readLinuxFdinfoVramByPci,
  stripManagedGraphicsEnv,
} = require("./graphicsCard.cjs");

function makeTempDir(prefix = "lens-gpu-card-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sampleTwoCards() {
  return [
    {
      id: "pci:0x10de:0x2d04:0000:01:00.0",
      vendor: VENDOR_NVIDIA,
      device: "0x2d04",
      pciBusId: "0000:01:00.0",
      renderNode: "renderD129",
      nvidiaIndex: 0,
      bootVga: false,
      integrated: false,
      vramBytes: 16311 * 1024 * 1024,
      name: "NVIDIA GeForce RTX 5060 Ti",
      shortName: "NVIDIA GeForce RTX 5060 Ti",
      label: "NVIDIA GeForce RTX 5060 Ti, 16 GB",
      vulkanIcdPath: "/usr/share/vulkan/icd.d/nvidia_icd.json",
    },
    {
      id: "pci:0x1002:0x13c0:0000:10:00.0",
      vendor: VENDOR_AMD,
      device: "0x13c0",
      pciBusId: "0000:10:00.0",
      renderNode: "renderD128",
      nvidiaIndex: null,
      bootVga: true,
      integrated: true,
      vramBytes: 536870912,
      name: "AMD Radeon",
      shortName: "AMD Radeon",
      label: "AMD Radeon, in the processor",
      vulkanIcdPath: "/usr/share/vulkan/icd.d/radeon_icd.json",
    },
  ];
}

test("graphics choice persists across restarts and applies minimal Linux NVIDIA / Mesa env vars", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
  // Initial start in Automatic defaults to the dedicated card when one is present
  const initialEnv = {};
  const initialSwitches = new Map();
  const initialBoot = prepareStartupGraphicsSelection({
    stateStore: store,
    cards,
    platform: "linux",
    env: initialEnv,
    getSwitchValue: (name) => initialSwitches.get(name) || "",
    appendSwitch: (name, value) => initialSwitches.set(name, value === undefined ? "" : value),
  });
  assert.equal(initialBoot.supported, true);
  assert.equal(initialBoot.appliedCard?.id, cards[0].id);
  assert.equal(initialBoot.state.selectedCardId, AUTO_CARD_ID);
  assert.equal(initialBoot.state.tryingCardId, cards[0].id);
  assert.equal(initialBoot.state.tryingFromAuto, true);
  assert.deepEqual(initialEnv, {});
  assert.equal(initialSwitches.get("use-gl"), "angle");
  assert.equal(initialSwitches.get("use-angle"), "vulkan");

  // Hand-choosing the built-in card persists and marks restartRequired until next boot
  const initialController = createGraphicsController({
    stateStore: store,
    startupResult: initialBoot,
    platform: "linux",
    getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
  });
  const afterSelectBuiltin = initialController.setSelectedCard(cards[1].id);
  assert.equal(afterSelectBuiltin.ok, true);
  assert.equal(afterSelectBuiltin.error, null);
  assert.equal(afterSelectBuiltin.selectedCardId, cards[1].id);
  assert.equal(afterSelectBuiltin.restartRequired, true);

  // Hand-choosing RTX 5060 Ti explicitly also persists (and needs no restart when already applied)
  const afterSelect = initialController.setSelectedCard(cards[0].id);
  assert.equal(afterSelect.ok, true);
  assert.equal(afterSelect.error, null);
  assert.equal(afterSelect.selectedCardId, cards[0].id);
  assert.equal(afterSelect.restartRequired, false);

    // Next start writes trying marker BEFORE Chromium spawns and applies ANGLE-on-Vulkan switches
    // (without gpu-launcher) while leaving main's process.env untouched.
    const nextStartEnv = { DRI_PRIME: "1" };
    const switches = new Map();
    const nextBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: nextStartEnv,
      getSwitchValue: (name) => switches.get(name) || "",
      appendSwitch: (name, value) => switches.set(name, value === undefined ? "" : value),
    });
    assert.equal(nextBoot.appliedCard?.id, cards[0].id);
    assert.deepEqual(nextStartEnv, { DRI_PRIME: "1" });
    assert.equal(switches.has("gpu-launcher"), false);
    assert.equal(switches.get("use-gl"), "angle");
    assert.equal(switches.get("use-angle"), "vulkan");
    assert.equal(switches.get("enable-features"), "Vulkan,DefaultANGLEVulkan,VulkanFromANGLE");
    assert.equal(switches.has("ignore-gpu-blocklist"), true);
    assert.equal(store.load().tryingCardId, cards[0].id);

    // First paint with hardware compositing clears trying marker and keeps selection
    const nextController = createGraphicsController({
      stateStore: store,
      startupResult: nextBoot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
    });
    const paint = await nextController.verifyFirstPaint({
      renderer: "ANGLE (NVIDIA, Vulkan 1.4.312 (NVIDIA GeForce RTX 5060 Ti), NVIDIA)",
    });
    assert.equal(paint.checked, true);
    assert.equal(paint.reverted, false);
    assert.equal(paint.hardwareOk, true);
    assert.equal(paint.activeCardId, cards[0].id);
    assert.equal(store.load().tryingCardId, null);
    assert.equal(store.load().selectedCardId, cards[0].id);

    // Display card (boot_vga = 1) needs no switches ("stay there") and does not mutate process.env
    const amdDir = computeLaunchDirectives(cards[1], { platform: "linux" });
    assert.deepEqual(amdDir.envSet, {});
    assert.deepEqual(amdDir.envDelete, []);
    assert.deepEqual(amdDir.chromiumSwitches, []);
    assert.deepEqual(amdDir.chromiumFeatures, []);
    assert.equal(amdDir.linuxSystemDefault, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unfinished trying marker reverts to Automatic on next start with one-time notice", () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    // Previous launch selected RTX and started trying, then crashed/froze black before first paint
    store.save({
      selectedCardId: cards[0].id,
      selectedCardName: cards[0].shortName,
      tryingCardId: cards[0].id,
      tryingCardName: cards[0].shortName,
      tryingStartedAt: Date.now() - 5000,
    });

    const env = {};
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env,
    });
    assert.equal(boot.revertedOnStartup, true);
    assert.equal(boot.appliedCard?.id, cards[1].id);
    assert.deepEqual(env, {});

    const persisted = store.load();
    assert.equal(persisted.selectedCardId, cards[1].id);
    assert.equal(persisted.tryingCardId, null);
    assert.equal(persisted.fallbackNotice.cardId, cards[0].id);
    assert.equal(persisted.fallbackNotice.reason, "previous_start_incomplete");
    assert.equal(persisted.fallbackNotice.shown, false);
    assert.equal(
      formatFallbackMessage(persisted.fallbackNotice.cardName, {
        forThisStartOnly: persisted.fallbackNotice.forThisStartOnly,
        fallbackTargetName: persisted.fallbackNotice.fallbackTargetName,
      }),
      "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it switched to AMD Radeon for now.",
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("software compositing (e.g. Xvfb No DRI3) reverts chosen card to Automatic immediately", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    assert.equal(boot.appliedCard?.id, cards[0].id);

    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "disabled_software" }),
    });
    const res = await ctrl.verifyFirstPaint();
    assert.equal(res.checked, true);
    assert.equal(res.reverted, true);
    assert.equal(res.software, true);

    const snap = ctrl.getSyncSnapshot();
    assert.equal(snap.selectedCardId, cards[1].id);
    assert.equal(snap.fallbackNotice?.cardId, cards[0].id);
    assert.equal(
      snap.fallbackNotice?.message,
      "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it switched to AMD Radeon for now.",
    );
    assert.equal(snap.fallbackNotice?.shown, false);
    assert.equal(ctrl.acknowledgeFallbackNotice(), true);
    assert.equal(ctrl.getSyncSnapshot().fallbackNotice?.shown, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("two GPU crashes at startup revert chosen card to Automatic", () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();
  let clock = 10_000;

  try {
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
      now: () => clock,
    });
    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      now: () => clock,
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
    });

    const first = ctrl.noteGpuCrash({ recentCrashTimestamps: [clock - 300_000] });
    assert.equal(first.reverted, false);
    assert.equal(store.load().selectedCardId, cards[0].id);

    clock += 5_000;
    const second = ctrl.noteGpuCrash({ recentCrashTimestamps: [clock - 5_000] });
    assert.equal(second.reverted, true);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().fallbackNotice.cardId, cards[0].id);
    assert.equal(store.load().fallbackNotice.reason, "startup_gpu_crash");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unknown or removed card falls back cleanly to Automatic with zero overrides", () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    store.save({
      selectedCardId: "pci:0x10de:0x9999:0000:99:00.0",
      selectedCardName: "NVIDIA GeForce RTX 9999",
    });
    const env = {};
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env,
    });
    assert.equal(boot.revertedOnStartup, true);
    assert.equal(boot.appliedCard, null);
    assert.deepEqual(env, {});
    assert.equal(store.load().selectedCardId, AUTO_CARD_ID);
    assert.equal(store.load().fallbackNotice.reason, "card_missing");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("single card or macOS hides the Graphics group; Windows uses high-performance/low-power switches", () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    const single = prepareStartupGraphicsSelection({
      stateStore: store,
      cards: [cards[1]],
      platform: "linux",
      env: {},
    });
    assert.equal(single.supported, false);

    const mac = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "darwin",
      env: {},
    });
    assert.equal(mac.supported, false);

    const winSwitches = [];
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const winBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "win32",
      env: {},
      appendSwitch: (s) => winSwitches.push(s),
    });
    assert.equal(winBoot.appliedCard?.id, cards[0].id);
    assert.deepEqual(winSwitches, ["force_high_performance_gpu"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Linux DRM detection, Windows WMI parsing, and true VRAM reading", async () => {
  const tmp = makeTempDir();
  const drmRoot = path.join(tmp, "drm");
  const nvDev = path.join(tmp, "pci", "0000:01:00.0");
  const amdDev = path.join(tmp, "pci", "0000:10:00.0");
  fs.mkdirSync(path.join(nvDev, "drm", "renderD129"), { recursive: true });
  fs.mkdirSync(path.join(amdDev, "drm", "renderD128"), { recursive: true });
  fs.writeFileSync(path.join(nvDev, "vendor"), "0x10de\n");
  fs.writeFileSync(path.join(nvDev, "device"), "0x2d04\n");
  fs.writeFileSync(path.join(nvDev, "boot_vga"), "0\n");
  fs.writeFileSync(path.join(amdDev, "vendor"), "0x1002\n");
  fs.writeFileSync(path.join(amdDev, "device"), "0x13c0\n");
  fs.writeFileSync(path.join(amdDev, "boot_vga"), "1\n");
  fs.writeFileSync(path.join(amdDev, "mem_info_vram_total"), "536870912\n");
  fs.mkdirSync(path.join(drmRoot, "card0"), { recursive: true });
  fs.mkdirSync(path.join(drmRoot, "card1"), { recursive: true });
  fs.symlinkSync(nvDev, path.join(drmRoot, "card0", "device"));
  fs.symlinkSync(amdDev, path.join(drmRoot, "card1", "device"));

  try {
    const detected = detectLinuxGraphicsCards({
      drmRoot,
      execFileSyncFn: () => "0, NVIDIA GeForce RTX 5060 Ti, 16311, 00000000:01:00.0\n",
    });
    assert.equal(detected.length, 2);
    assert.equal(detected[0].nvidiaIndex, 0);
    assert.equal(detected[0].label, "NVIDIA GeForce RTX 5060 Ti, 16 GB");
    assert.equal(detected[1].label, "AMD Radeon, in the processor");

    const winRaw = [
      { Name: "Microsoft Basic Display Adapter", AdapterRAM: 0, PNPDeviceID: "ROOT\\BASIC" },
      {
        Name: "NVIDIA GeForce RTX 4070",
        AdapterRAM: 4293918720,
        PNPDeviceID: "PCI\\VEN_10DE&DEV_2786\\4&AAA&0&0008",
      },
      {
        Name: "NVIDIA GeForce RTX 5060 Ti",
        AdapterRAM: 4293918720,
        QwMemorySize: 17179869184,
        PNPDeviceID: "PCI\\VEN_10DE&DEV_2D04\\4&BBB&0&0010",
      },
      {
        Name: "Intel(R) UHD Graphics 770",
        AdapterRAM: 1073741824,
        PNPDeviceID: "PCI\\VEN_8086&DEV_4680\\3&CCC&0&0000",
      },
    ];
    const winCards = parseWindowsVideoControllers(JSON.stringify(winRaw));
    const winCardsReversed = parseWindowsVideoControllers(JSON.stringify([...winRaw].reverse()));
    assert.equal(winCards.length, 3);
    assert.equal(winCards[0].label, "NVIDIA GeForce RTX 5060 Ti, 16 GB");
    assert.equal(winCards[1].label, "NVIDIA GeForce RTX 4070");
    assert.equal(winCards[2].integrated, true);
    // Windows card IDs are derived from PNPDeviceID and never depend on enumeration order.
    assert.deepEqual(
      winCards.map((c) => c.id),
      winCardsReversed.map((c) => c.id),
    );
    assert.equal(winCards[0].id, "win:pci\\ven_10de&dev_2d04\\4&bbb&0&0010");

    const pmonOut = [
      "# gpu         pid   type     fb   ccpm    command",
      "    0       4242      G    240      -    electron",
      "    0       9999      G    800      -    other",
    ].join("\n");
    const usedBytes = parseNvidiaPmonMbForPids(pmonOut, [4242]);
    assert.equal(formatMemoryUsage(usedBytes, 16311 * 1024 * 1024), "240 MB of 16 GB");
    assert.equal(parseNvidiaPmonMbForPids(pmonOut, [1111]), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("relaunch strips Lens-applied env vars, failed marker write refuses override, and shown fallback clears next start", () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    // 1. User-provided DRI_PRIME without LENS_GRAPHICS_ENV_APPLIED is preserved
    const externalEnv = { DRI_PRIME: "1" };
    assert.equal(clearAppliedGraphicsEnv(externalEnv), false);
    assert.equal(externalEnv.DRI_PRIME, "1");

    // 2. Lens-applied NVIDIA env is stripped cleanly on relaunch (even when Automatic selects RTX via Vulkan)
    const lensEnv = {
      __NV_PRIME_RENDER_OFFLOAD: "1",
      __GLX_VENDOR_LIBRARY_NAME: "nvidia",
      [LENS_GRAPHICS_ENV_APPLIED]: "1",
    };
    const autoBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: lensEnv,
    });
    assert.equal(autoBoot.appliedCard?.id, cards[0].id);
    assert.equal(lensEnv.__NV_PRIME_RENDER_OFFLOAD, undefined);
    assert.equal(lensEnv.__GLX_VENDOR_LIBRARY_NAME, undefined);
    assert.equal(lensEnv[LENS_GRAPHICS_ENV_APPLIED], undefined);

    // 3. If tryingCardId cannot be saved to disk, overrides are NOT applied
    const failingStore = {
      load: () => ({
        selectedCardId: cards[0].id,
        selectedCardName: cards[0].shortName,
        tryingCardId: null,
        tryingCardName: null,
        tryingStartedAt: null,
        fallbackNotice: null,
      }),
      save: () => false,
    };
    const safeEnv = {};
    const safeBoot = prepareStartupGraphicsSelection({
      stateStore: failingStore,
      cards,
      platform: "linux",
      env: safeEnv,
    });
    assert.equal(safeBoot.appliedCard, null);
    assert.deepEqual(safeEnv, {});

    // 4. Clean GPU exits do not trigger crash fallback; hand-chosen fallback notice stays findable in Settings
    store.save({
      selectedCardId: cards[1].id,
      selectedCardName: cards[1].shortName,
      fallbackNotice: {
        cardId: cards[0].id,
        cardName: cards[0].shortName,
        reason: "software_compositing",
        forThisStartOnly: false,
        fallbackTargetName: cards[1].shortName,
        shown: true,
        at: Date.now() - 10_000,
      },
    });
    const nextBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    assert.equal(nextBoot.state.fallbackNotice?.cardId, cards[0].id);
    assert.equal(store.load().fallbackNotice?.cardId, cards[0].id);

    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const activeBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: activeBoot,
      platform: "linux",
    });
    assert.equal(ctrl.noteGpuCrash({ reason: "clean-exit", crashesInWindow: 5 }).reverted, false);
    assert.equal(ctrl.didRevertOnCrash(), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("systemd user services disable self-restart while desktop launches allow it", () => {
  const fakeCgroupService = {
    readFileSync: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/lens-projects-run.service\n",
  };
  const fakeCgroupScope = {
    readFileSync: () => "0::/user.slice/user-1000.slice/user@1000.service/app.slice/app-gnome-egregore-1234.scope\n",
  };

  // Unpackaged / dev launch: never self-restart
  assert.equal(
    detectCanSelfRestart({ platform: "linux", isPackaged: false, env: {}, fsMod: fakeCgroupScope }),
    false,
  );
  // Packaged under systemd service via INVOCATION_ID: refuse self-restart
  assert.equal(
    detectCanSelfRestart({
      platform: "linux",
      isPackaged: true,
      env: { INVOCATION_ID: "abc123def456" },
      fsMod: fakeCgroupScope,
    }),
    false,
  );
  // Packaged under systemd .service cgroup even without INVOCATION_ID: refuse self-restart
  assert.equal(
    detectCanSelfRestart({ platform: "linux", isPackaged: true, env: {}, fsMod: fakeCgroupService }),
    false,
  );
  // Normal Linux desktop launch (.scope, no INVOCATION_ID): allow self-restart
  assert.equal(
    detectCanSelfRestart({ platform: "linux", isPackaged: true, env: {}, fsMod: fakeCgroupScope }),
    true,
  );
  // Packaged Windows launch: allow self-restart
  assert.equal(
    detectCanSelfRestart({ platform: "win32", isPackaged: true, env: {} }),
    true,
  );
});

test("Linux Vulkan gpu-launcher leaves main and child process.env clean, merges enable-features, and omits cards without a valid ICD file", () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    // 1. Existing enable-features are merged without duplicates (in both directions)
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const parentEnv = { PATH: process.env.PATH, LENS_CHILD_KEEP: "yes", DRI_PRIME: "1" };
    const switches = new Map([
      ["enable-features", "DocumentPolicyIncludeJSCallStacksInCrashReports,Vulkan"],
    ]);
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: parentEnv,
      getSwitchValue: (name) => switches.get(name) || "",
      appendSwitch: (name, value) => switches.set(name, value === undefined ? "" : value),
    });
    assert.equal(boot.appliedCard?.id, cards[0].id);
    assert.equal(
      switches.get("enable-features"),
      "DocumentPolicyIncludeJSCallStacksInCrashReports,Vulkan,DefaultANGLEVulkan,VulkanFromANGLE",
    );
    assert.equal(
      mergeChromiumFeatures(switches.get("enable-features"), [
        "DocumentPolicyIncludeJSCallStacksInCrashReports",
      ]),
      "DocumentPolicyIncludeJSCallStacksInCrashReports,Vulkan,DefaultANGLEVulkan,VulkanFromANGLE",
    );

    // Main process.env stays completely untouched so child processes inherit zero GPU overrides.
    assert.equal("__NV_PRIME_RENDER_OFFLOAD" in parentEnv, false);
    assert.equal("__GLX_VENDOR_LIBRARY_NAME" in parentEnv, false);
    assert.equal("VK_DRIVER_FILES" in parentEnv, false);
    assert.equal(LENS_GRAPHICS_ENV_APPLIED in parentEnv, false);
    assert.equal(parentEnv.DRI_PRIME, "1");

    const childRes = spawnSync(
      process.execPath,
      [
        "-e",
        "process.stdout.write(JSON.stringify({nv:process.env.__NV_PRIME_RENDER_OFFLOAD??null,glx:process.env.__GLX_VENDOR_LIBRARY_NAME??null,vk:process.env.VK_DRIVER_FILES??null,dri:process.env.DRI_PRIME??null,keep:process.env.LENS_CHILD_KEEP??null}))",
      ],
      { env: stripManagedGraphicsEnv(parentEnv), encoding: "utf8" },
    );
    assert.equal(childRes.status, 0, childRes.stderr);
    assert.deepEqual(JSON.parse(childRes.stdout), {
      nv: null,
      glx: null,
      vk: null,
      dri: "1",
      keep: "yes",
    });

    // 2. /etc/vulkan/icd.d takes precedence over /usr/share/vulkan/icd.d; missing ICD omits card
    const etcDir = path.join(tmp, "etc-icd");
    const usrDir = path.join(tmp, "usr-icd");
    fs.mkdirSync(etcDir, { recursive: true });
    fs.mkdirSync(usrDir, { recursive: true });
    fs.writeFileSync(path.join(etcDir, "nvidia_icd.json"), "{}\n");
    fs.writeFileSync(path.join(usrDir, "nvidia_icd.json"), "{}\n");
    fs.writeFileSync(path.join(usrDir, "radeon_icd.json"), "{}\n");

    assert.equal(
      findLinuxVulkanIcdPath(VENDOR_NVIDIA, { icdDirs: [etcDir, usrDir] }),
      path.join(etcDir, "nvidia_icd.json"),
    );
    assert.equal(
      findLinuxVulkanIcdPath(VENDOR_AMD, { icdDirs: [etcDir, usrDir] }),
      path.join(usrDir, "radeon_icd.json"),
    );
    assert.equal(findLinuxVulkanIcdPath(VENDOR_INTEL, { icdDirs: [etcDir, usrDir] }), null);

    // Without NVIDIA Vulkan ICD file, no Linux choice is offered (cannot steer without Vulkan).
    const noNvidiaCards = [
      { ...cards[0], vulkanIcdPath: null },
      { ...cards[1], vulkanIcdPath: path.join(usrDir, "radeon_icd.json") },
    ];
    assert.equal(buildSelectableChoices(noNvidiaCards, { platform: "linux" }).length, 0);

    // When the displays already hang on the discrete card (bootVga=true on RTX), do not offer weaker card.
    const discreteBootCards = [
      { ...cards[0], bootVga: true },
      { ...cards[1], bootVga: false },
    ];
    assert.equal(buildSelectableChoices(discreteBootCards, { platform: "linux" }).length, 0);

    // Choosing the display card (bootVga=true) by name emits zero switches and leaves process.env untouched.
    store.save({ selectedCardId: cards[1].id, selectedCardName: cards[1].shortName });
    const displaySwitches = new Map();
    const displayEnv = { PATH: process.env.PATH, DRI_PRIME: "1" };
    const displayBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: displayEnv,
      getSwitchValue: (name) => displaySwitches.get(name) || "",
      appendSwitch: (name, value) => displaySwitches.set(name, value === undefined ? "" : value),
    });
    assert.equal(displayBoot.appliedCard?.id, cards[1].id);
    assert.equal(displaySwitches.size, 0);
    assert.deepEqual(displayEnv, { PATH: process.env.PATH, DRI_PRIME: "1" });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("load without paint signal leaves trying marker intact for next-start recovery", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    assert.equal(store.load().tryingCardId, cards[0].id);

    // Controller created and window loaded without ever delivering a paint confirmation:
    // tryingCardId must still remain on disk so the next start reverts automatically.
    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
    });
    assert.equal(store.load().tryingCardId, cards[0].id);
    await ctrl.getStatus();
    assert.equal(store.load().tryingCardId, cards[0].id);

    // Next start observes the unfinished marker and recovers back to Automatic
    const recoveryEnv = {};
    const recoveryBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: recoveryEnv,
    });
    assert.equal(recoveryBoot.revertedOnStartup, true);
    assert.equal(recoveryBoot.appliedCard?.id, cards[1].id);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().fallbackNotice?.cardId, cards[0].id);
    assert.equal(store.load().fallbackNotice?.reason, "previous_start_incomplete");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("confirmed active-adapter mismatch reverts chosen card even when hardware compositing is enabled", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const logs = [];
    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x1002, deviceId: 0x13c0, active: true }],
        auxAttributes: { glRenderer: "" },
      }),
    });

    const verifyRes = await handleGraphicsPainted(ctrl, {
      renderer: "ANGLE (AMD, AMD Radeon Graphics (radeonsi, raphael_mendocino), OpenGL 4.6)",
      tellLogs: (entry) => logs.push(entry),
    });
    assert.equal(verifyRes.reverted, true);
    assert.equal(verifyRes.mismatch, true);
    assert.equal(verifyRes.activeCardId, cards[1].id);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().fallbackNotice?.cardId, cards[0].id);
    assert.equal(store.load().fallbackNotice?.reason, "active_adapter_mismatch");
    assert.equal(logs.some((e) => e.event === "lens.graphics.fallback" && e.data.reason === "active_adapter_mismatch"), true);
    assert.equal(logs.some((e) => e.event === "lens.graphics.startup" && e.data.differs === true && e.data.reason === "active_adapter_mismatch"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Linux PRIME offload: active flag on AMD with NVIDIA WebGL renderer keeps NVIDIA and reports it in Settings", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const logs = [];
    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      // System display GPU (AMD) is marked active=true and glRenderer is empty, while WebGL draws on RTX 5060 Ti.
      getGPUInfo: async () => ({
        gpuDevice: [
          { vendorId: 0x1002, deviceId: 0x13c0, active: true },
          { vendorId: 0x10de, deviceId: 0x2d04, active: false },
        ],
        auxAttributes: { glRenderer: "" },
      }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) =>
        cb(null, "# gpu pid type fb ccpm command\n 0 4242 G 240 - electron\n"),
      fsMod: {
        readdirSync: (p) => (p.endsWith("/fdinfo") ? ["12"] : []),
        readFileSync: () => "drm-pdev:\t0000:10:00.0\ndrm-client-id:\t7\ndrm-memory-vram:\t4096 KiB\n",
      },
    });

    const verifyRes = await handleGraphicsPainted(ctrl, {
      renderer: "ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 5060 Ti/PCIe/SSE2, OpenGL 4.5.0)",
      tellLogs: (entry) => logs.push(entry),
    });
    assert.equal(verifyRes.reverted, false);
    assert.equal(verifyRes.mismatch, false);
    assert.equal(verifyRes.activeCardId, cards[0].id);
    assert.equal(store.load().selectedCardId, cards[0].id);
    assert.equal(store.load().tryingCardId, null);
    assert.equal(store.load().fallbackNotice, null);
    assert.equal(logs.filter((e) => e.event === "lens.graphics.fallback").length, 0);
    assert.equal(logs.filter((e) => e.event === "lens.graphics.startup").length, 1);
    assert.equal(logs[0].data.differs, false);
    assert.equal(logs[0].data.reason, null);
    assert.equal(logs[0].data.activeCardName, "NVIDIA GeForce RTX 5060 Ti");

    // Settings uses the exact same renderer source and VRAM reading for the active card.
    const status = await ctrl.getStatus();
    assert.equal(status.activeCardId, cards[0].id);
    assert.equal(status.activeCardName, "NVIDIA GeForce RTX 5060 Ti");
    assert.equal(status.vramLabel, "240 MB of 16 GB");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Linux fallback evidence uses concrete GPU device nodes, ignores generic control handles, and keeps conflicting evidence unknown", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();

  try {
    // 1. Concrete single-card open device nodes (/dev/nvidia0 + /dev/dri/renderD129 for the same RTX card)
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const bootOpenFd = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const ctrlOpenFd = createGraphicsController({
      stateStore: store,
      startupResult: bootOpenFd,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x1002, deviceId: 0x13c0, active: true }],
        auxAttributes: { glRenderer: "" },
      }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error("nvidia-smi unavailable")),
      fsMod: {
        readdirSync: (p) => (p === "/proc/4242/fd" ? ["10", "11"] : []),
        readlinkSync: (p) => (p.endsWith("/10") ? "/dev/dri/renderD129" : "/dev/nvidia0"),
      },
    });
    const resOpenFd = await handleGraphicsPainted(ctrlOpenFd, { renderer: null });
    assert.equal(resOpenFd.reverted, false);
    assert.equal(resOpenFd.activeCardId, cards[0].id);
    const statusOpenFd = await ctrlOpenFd.getStatus();
    assert.equal(statusOpenFd.activeCardId, cards[0].id);
    assert.equal(statusOpenFd.activeCardName, "NVIDIA GeForce RTX 5060 Ti");

    // 2. Generic control handle only (/dev/nvidiactl) is NOT proof of rendering -> unknown, no false fallback
    store.save({ selectedCardId: cards[1].id, selectedCardName: cards[1].shortName });
    const bootCtlOnly = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const ctrlCtlOnly = createGraphicsController({
      stateStore: store,
      startupResult: bootCtlOnly,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({ auxAttributes: { glRenderer: "" } }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error("unavailable")),
      fsMod: {
        readdirSync: (p) => (p === "/proc/4242/fd" ? ["10", "11"] : []),
        readlinkSync: (p) => (p.endsWith("/10") ? "/dev/nvidiactl" : "/dev/nvidia-modeset"),
      },
    });
    const resCtlOnly = await handleGraphicsPainted(ctrlCtlOnly, { renderer: null });
    assert.equal(resCtlOnly.reverted, false);
    assert.equal(resCtlOnly.mismatch, false);
    assert.equal(resCtlOnly.activeCardId, null);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().tryingCardId, null);
    const statusCtlOnly = await ctrlCtlOnly.getStatus();
    assert.equal(statusCtlOnly.activeCardId, null);
    assert.equal(statusCtlOnly.activeCardName, null);

    // 3. Control handle + AMD render node (/dev/nvidiactl + /dev/dri/renderD128): resolves to AMD, keeps AMD choice
    store.save({ selectedCardId: cards[1].id, selectedCardName: cards[1].shortName });
    const bootCtlAmd = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const ctrlCtlAmd = createGraphicsController({
      stateStore: store,
      startupResult: bootCtlAmd,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({ auxAttributes: { glRenderer: "" } }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error("unavailable")),
      fsMod: {
        readdirSync: (p) => (p === "/proc/4242/fd" ? ["10", "11"] : []),
        readlinkSync: (p) => (p.endsWith("/10") ? "/dev/nvidiactl" : "/dev/dri/renderD128"),
      },
    });
    const resCtlAmd = await handleGraphicsPainted(ctrlCtlAmd, { renderer: null });
    assert.equal(resCtlAmd.reverted, false);
    assert.equal(resCtlAmd.mismatch, false);
    assert.equal(resCtlAmd.activeCardId, cards[1].id);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().tryingCardId, null);
    const statusCtlAmd = await ctrlCtlAmd.getStatus();
    assert.equal(statusCtlAmd.activeCardId, cards[1].id);
    assert.equal(statusCtlAmd.activeCardName, "AMD Radeon");
    assert.equal(statusCtlAmd.activeCardIntegrated, true);

    // 4. Distinct adapter device nodes (/dev/nvidia0 + /dev/dri/renderD128) without renderer/VRAM: ambiguous -> unknown, no false fallback
    store.save({ selectedCardId: cards[1].id, selectedCardName: cards[1].shortName });
    const bootMixedNodes = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const ctrlMixedNodes = createGraphicsController({
      stateStore: store,
      startupResult: bootMixedNodes,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({ auxAttributes: { glRenderer: "" } }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error("unavailable")),
      fsMod: {
        readdirSync: (p) => (p === "/proc/4242/fd" ? ["10", "11"] : []),
        readlinkSync: (p) => (p.endsWith("/10") ? "/dev/nvidia0" : "/dev/dri/renderD128"),
      },
    });
    const resMixedNodes = await handleGraphicsPainted(ctrlMixedNodes, { renderer: null });
    assert.equal(resMixedNodes.reverted, false);
    assert.equal(resMixedNodes.mismatch, false);
    assert.equal(resMixedNodes.activeCardId, null);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().tryingCardId, null);

    // 5. Conflicting VRAM evidence (pmon NVIDIA + fdinfo AMD) with one open device (/dev/nvidia0) and no renderer:
    //    stays unknown (open device does not override conflicting VRAM) and causes no false fallback
    store.save({ selectedCardId: cards[1].id, selectedCardName: cards[1].shortName });
    const bootConflictVram = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const ctrlConflictVram = createGraphicsController({
      stateStore: store,
      startupResult: bootConflictVram,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({ auxAttributes: { glRenderer: "" } }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) =>
        cb(null, "# gpu pid type fb ccpm command\n 0 4242 G 240 - electron\n"),
      fsMod: {
        readdirSync: (p) => (p.endsWith("/fdinfo") ? ["12"] : p === "/proc/4242/fd" ? ["10"] : []),
        readFileSync: () => "drm-pdev:\t0000:10:00.0\ndrm-client-id:\t7\ndrm-memory-vram:\t65536 KiB\n",
        readlinkSync: () => "/dev/nvidia0",
      },
    });
    const resConflictVram = await handleGraphicsPainted(ctrlConflictVram, { renderer: null });
    assert.equal(resConflictVram.reverted, false);
    assert.equal(resConflictVram.mismatch, false);
    assert.equal(resConflictVram.activeCardId, null);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().tryingCardId, null);
    const statusConflictVram = await ctrlConflictVram.getStatus();
    assert.equal(statusConflictVram.activeCardId, null);
    assert.equal(statusConflictVram.activeCardName, null);
    assert.equal(statusConflictVram.vramLabel, null);

    // 6. No renderer string, no VRAM, no open device files, and gpuDevice[].active on AMD:
    //    unknown active card is NOT a mismatch when compositing is enabled, and Settings omits activeCardName.
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const bootUnknown = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
    });
    const ctrlUnknown = createGraphicsController({
      stateStore: store,
      startupResult: bootUnknown,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x1002, deviceId: 0x13c0, active: true }],
        auxAttributes: { glRenderer: "" },
      }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error("unavailable")),
      fsMod: {
        readdirSync: () => {
          throw new Error("EACCES");
        },
      },
    });
    const resUnknown = await handleGraphicsPainted(ctrlUnknown, { renderer: null });
    assert.equal(resUnknown.reverted, false);
    assert.equal(resUnknown.mismatch, false);
    assert.equal(resUnknown.activeCardId, null);
    assert.equal(store.load().selectedCardId, cards[0].id);
    assert.equal(store.load().tryingCardId, null);
    const statusUnknown = await ctrlUnknown.getStatus();
    assert.equal(statusUnknown.activeCardId, null);
    assert.equal(statusUnknown.activeCardName, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("same-class Windows GPUs and multiple NVIDIA Linux GPUs collapse into distinguishable choices", () => {
  const winTwoDiscreteOnly = parseWindowsVideoControllers(
    JSON.stringify([
      {
        Name: "NVIDIA GeForce RTX 5060 Ti",
        QwMemorySize: 17179869184,
        PNPDeviceID: "PCI\\VEN_10DE&DEV_2D04\\4&1&0&0008",
      },
      {
        Name: "NVIDIA GeForce RTX 4070",
        QwMemorySize: 12884901888,
        PNPDeviceID: "PCI\\VEN_10DE&DEV_2786\\4&2&0&0010",
      },
    ]),
  );
  const winTwoDiscreteChoices = buildSelectableChoices(winTwoDiscreteOnly, { platform: "win32" });
  assert.equal(winTwoDiscreteChoices.length, 1);
  assert.equal(winTwoDiscreteChoices[0].id, "win:class:high_performance");

  const winMixed = [
    ...winTwoDiscreteOnly,
    ...parseWindowsVideoControllers(
      JSON.stringify([
        {
          Name: "Intel(R) UHD Graphics 770",
          AdapterRAM: 1073741824,
          PNPDeviceID: "PCI\\VEN_8086&DEV_4680\\3&3&0&0000",
        },
      ]),
    ),
  ];
  const winMixedChoices = buildSelectableChoices(winMixed, { platform: "win32" });
  assert.equal(winMixedChoices.length, 2);
  assert.deepEqual(
    winMixedChoices.map((c) => computeLaunchDirectives(c, { platform: "win32" }).chromiumSwitches),
    [["force_high_performance_gpu"], ["force_low_power_gpu"]],
  );

  const linuxTwoNvidiaOnly = [
    {
      id: "pci:0x10de:0x2d04:0000:01:00.0",
      vendor: VENDOR_NVIDIA,
      device: "0x2d04",
      pciBusId: "0000:01:00.0",
      nvidiaIndex: 0,
      integrated: false,
      vramBytes: 16311 * 1024 * 1024,
      name: "NVIDIA GeForce RTX 5060 Ti",
      shortName: "NVIDIA GeForce RTX 5060 Ti",
      label: "NVIDIA GeForce RTX 5060 Ti, 16 GB",
      vulkanIcdPath: "/usr/share/vulkan/icd.d/nvidia_icd.json",
    },
    {
      id: "pci:0x10de:0x2786:0000:02:00.0",
      vendor: VENDOR_NVIDIA,
      device: "0x2786",
      pciBusId: "0000:02:00.0",
      nvidiaIndex: 1,
      integrated: false,
      vramBytes: 12288 * 1024 * 1024,
      name: "NVIDIA GeForce RTX 4070",
      shortName: "NVIDIA GeForce RTX 4070",
      label: "NVIDIA GeForce RTX 4070, 12 GB",
      vulkanIcdPath: "/usr/share/vulkan/icd.d/nvidia_icd.json",
    },
  ];
  // With two discrete cards on Linux, ANGLE-on-Vulkan cannot steer between them -> offer nothing.
  assert.equal(buildSelectableChoices(linuxTwoNvidiaOnly, { platform: "linux" }).length, 0);
  const linuxTwoNvidiaPlusAmd = [...linuxTwoNvidiaOnly, sampleTwoCards()[1]];
  assert.equal(buildSelectableChoices(linuxTwoNvidiaPlusAmd, { platform: "linux" }).length, 0);
});

test("VRAM matching uses NVIDIA GPU index and DRM PCI bus ID and never guesses active card without evidence", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const twoNvidiaPlusAmd = [
    {
      id: "pci:0x10de:0x2d04:0000:01:00.0",
      vendor: VENDOR_NVIDIA,
      device: "0x2d04",
      pciBusId: "0000:01:00.0",
      nvidiaIndex: 0,
      bootVga: false,
      integrated: false,
      vramBytes: 16311 * 1024 * 1024,
      name: "NVIDIA GeForce RTX 5060 Ti",
      shortName: "NVIDIA GeForce RTX 5060 Ti",
      label: "NVIDIA GeForce RTX 5060 Ti, 16 GB",
      vulkanIcdPath: "/usr/share/vulkan/icd.d/nvidia_icd.json",
    },
    {
      id: "pci:0x10de:0x2786:0000:02:00.0",
      vendor: VENDOR_NVIDIA,
      device: "0x2786",
      pciBusId: "0000:02:00.0",
      nvidiaIndex: 1,
      bootVga: false,
      integrated: false,
      vramBytes: 12288 * 1024 * 1024,
      name: "NVIDIA GeForce RTX 4070",
      shortName: "NVIDIA GeForce RTX 4070",
      label: "NVIDIA GeForce RTX 4070, 12 GB",
      vulkanIcdPath: "/usr/share/vulkan/icd.d/nvidia_icd.json",
    },
    sampleTwoCards()[1],
  ];

  try {
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards: twoNvidiaPlusAmd,
      platform: "linux",
      env: {},
    });

    // 1. NVIDIA pmon on GPU index 1 maps to RTX 4070 (12 GB), never GPU 0
    const ctrlGpuOne = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => null,
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) =>
        cb(null, "# gpu pid type fb ccpm command\n 1 4242 G 240 - electron\n"),
      fsMod: { readdirSync: () => { throw new Error("ENOENT"); } },
    });
    const stGpuOne = await ctrlGpuOne.getStatus();
    assert.equal(stGpuOne.activeCardId, twoNvidiaPlusAmd[1].id);
    assert.equal(stGpuOne.activeCardName, "NVIDIA GeForce RTX 4070");
    assert.equal(stGpuOne.vramLabel, "240 MB of 12 GB");

    // 2. Multi-GPU pmon usage is ambiguous -> omit VRAM and active card
    const multiPmon = parseNvidiaPmonByGpuForPids(
      "# gpu pid type fb ccpm command\n 0 4242 G 120 - electron\n 1 4242 G 120 - electron\n",
      [4242],
    );
    assert.equal(multiPmon.ambiguous, true);
    assert.equal(multiPmon.bytes, null);

    // 3. Linux fdinfo matches drm-pdev PCI bus ID; missing drm-pdev is omitted
    const fakeFdFsMatched = {
      readdirSync: () => ["12"],
      readFileSync: () => "drm-pdev:\t0000:10:00.0\ndrm-client-id:\t7\ndrm-memory-vram:\t131072 KiB\n",
    };
    const fdMatched = readLinuxFdinfoVramByPci([4242], fakeFdFsMatched);
    assert.equal(fdMatched.ambiguous, false);
    assert.equal(fdMatched.pciBusId, "0000:10:00.0");

    const fakeFdFsNoPdev = {
      readdirSync: () => ["12"],
      readFileSync: () => "drm-client-id:\t7\ndrm-memory-vram:\t131072 KiB\n",
    };
    const fdNoPdev = readLinuxFdinfoVramByPci([4242], fakeFdFsNoPdev);
    assert.equal(fdNoPdev.ambiguous, true);
    assert.equal(fdNoPdev.bytes, null);

    // 4. Zero evidence returns activeCardName=null (never guesses applied/boot/first card)
    const ctrlNoEvidence = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({}),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) => cb(new Error("unavailable")),
      fsMod: fakeFdFsNoPdev,
    });
    const stNoEvidence = await ctrlNoEvidence.getStatus();
    assert.equal(stNoEvidence.activeCardId, null);
    assert.equal(stNoEvidence.activeCardName, null);
    assert.equal(stNoEvidence.vramLabel, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("failed preference save keeps prior selection and surfaces save error through main handler", async () => {
  const cards = sampleTwoCards();
  const failingStore = {
    load: () => ({
      selectedCardId: AUTO_CARD_ID,
      selectedCardName: null,
      tryingCardId: null,
      tryingCardName: null,
      tryingStartedAt: null,
      fallbackNotice: null,
    }),
    save: () => false,
  };

  const boot = prepareStartupGraphicsSelection({
    stateStore: failingStore,
    cards,
    platform: "linux",
    env: {},
  });
  let statusEvents = 0;
  const ctrl = createGraphicsController({
    stateStore: failingStore,
    startupResult: boot,
    platform: "linux",
    getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
    onStatusChange: () => {
      statusEvents += 1;
    },
  });

  const ipcResult = await handleGraphicsSetCard(ctrl, cards[0].id);
  assert.equal(ipcResult.ok, false);
  assert.equal(ipcResult.error, "save_failed");
  assert.equal(ipcResult.selectedCardId, AUTO_CARD_ID);
  assert.equal(ipcResult.restartRequired, false);
  assert.equal(statusEvents, 0);

  const unknownResult = await handleGraphicsSetCard(ctrl, "pci:0x0000:0x0000:0000:99:00.0");
  assert.equal(unknownResult.ok, false);
  assert.equal(unknownResult.error, "unknown_card");
  assert.equal(unknownResult.selectedCardId, AUTO_CARD_ID);
  assert.equal(unknownResult.restartRequired, false);
});

test("same vendor with different known device ID omits active name, overrides secondary inference, and triggers Automatic fallback", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const winCards = parseWindowsVideoControllers(
    JSON.stringify([
      {
        Name: "NVIDIA GeForce RTX 5060 Ti",
        QwMemorySize: 17179869184,
        PNPDeviceID: "PCI\\VEN_10DE&DEV_2D04\\4&1&0&0008",
      },
      {
        Name: "AMD Radeon(TM) Graphics",
        AdapterRAM: 536870912,
        PNPDeviceID: "PCI\\VEN_1002&DEV_13C0\\4&2&0&0000",
      },
    ]),
  );

  try {
    store.save({ selectedCardId: winCards[0].id, selectedCardName: winCards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards: winCards,
      platform: "win32",
      env: {},
    });
    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "win32",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      // Active device on Windows has same vendor (NVIDIA 0x10de) but a different known device ID (0x2786 vs 0x2d04).
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x10de, deviceId: 0x2786, active: true }],
      }),
    });

    // Status must not falsely attribute active card to 0x2d04.
    const statusBefore = await ctrl.getStatus();
    assert.equal(statusBefore.activeCardId, null);
    assert.equal(statusBefore.activeCardName, null);
    assert.equal(statusBefore.vramLabel, null);

    // Paint verification detects the exact-ID mismatch and falls back to the built-in card.
    const verifyRes = await ctrl.verifyFirstPaint();
    assert.equal(verifyRes.reverted, true);
    assert.equal(verifyRes.mismatch, true);
    assert.equal(verifyRes.activeCardId, null);
    assert.equal(store.load().selectedCardId, winCards[1].id);
    assert.equal(store.load().fallbackNotice?.cardId, winCards[0].id);
    assert.equal(store.load().fallbackNotice?.reason, "active_adapter_mismatch");

    // On Linux, a renderer string naming a different NVIDIA model also triggers mismatch and omits active name.
    const linuxCards = sampleTwoCards();
    store.save({ selectedCardId: linuxCards[0].id, selectedCardName: linuxCards[0].shortName });
    const linuxBoot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards: linuxCards,
      platform: "linux",
      env: {},
    });
    const linuxCtrl = createGraphicsController({
      stateStore: store,
      startupResult: linuxBoot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x1002, deviceId: 0x13c0, active: true }],
        auxAttributes: { glRenderer: "ANGLE (NVIDIA Corporation, NVIDIA GeForce RTX 4070/PCIe/SSE2, OpenGL 4.5.0)" },
      }),
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) =>
        cb(null, "# gpu pid type fb ccpm command\n 0 4242 G 240 - electron\n"),
      fsMod: { readdirSync: () => { throw new Error("ENOENT"); } },
    });
    const linuxStatus = await linuxCtrl.getStatus();
    assert.equal(linuxStatus.activeCardId, null);
    assert.equal(linuxStatus.activeCardName, null);
    const linuxVerify = await linuxCtrl.verifyFirstPaint();
    assert.equal(linuxVerify.reverted, true);
    assert.equal(linuxVerify.mismatch, true);
    assert.equal(linuxVerify.activeCardId, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("failed Automatic fallback save after paint does not claim revert or bypass software recovery", async () => {
  const tmp = makeTempDir();
  const realStore = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();
  let allowSave = true;
  const flakyStore = {
    load: () => realStore.load(),
    save: (next) => (allowSave ? realStore.save(next) : false),
  };
  let clock = 10_000;

  try {
    realStore.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: flakyStore,
      cards,
      platform: "linux",
      env: {},
      now: () => clock,
    });
    const ctrl = createGraphicsController({
      stateStore: flakyStore,
      startupResult: boot,
      platform: "linux",
      now: () => clock,
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
    });

    // First paint succeeds and clears tryingCardId on disk while keeping selectedCardId = cards[0].id.
    const painted = await ctrl.verifyFirstPaint();
    assert.equal(painted.reverted, false);
    assert.equal(realStore.load().tryingCardId, null);
    assert.equal(realStore.load().selectedCardId, cards[0].id);

    // Disk now refuses saves during two startup GPU crashes.
    allowSave = false;
    ctrl.noteGpuCrash({ recentCrashTimestamps: [] });
    clock += 5_000;
    const secondCrash = ctrl.noteGpuCrash({ recentCrashTimestamps: [clock - 5_000] });

    // Revert must NOT report success or set didRevertOnCrash() when Automatic was not durably saved.
    assert.equal(secondCrash.reverted, false);
    assert.equal(ctrl.didRevertOnCrash(), false);
    assert.equal(realStore.load().selectedCardId, cards[0].id);
    assert.equal(ctrl.getSyncSnapshot().selectedCardId, cards[0].id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a computer whose only card is a discrete one offers no choice, yet says which kind it draws on", async () => {
  const only = { ...sampleTwoCards()[0], bootVga: true };
  const statusWith = async (extra = {}) => {
    const startupResult = prepareStartupGraphicsSelection({ cards: [only], platform: "linux", env: {} });
    return createGraphicsController({
      startupResult,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => null,
      getAppMetrics: () => [{ type: "GPU", pid: 4242 }],
      execFileFn: (_cmd, _args, _opts, cb) =>
        cb(null, "# gpu pid type fb ccpm command\n 0 4242 G 240 - electron\n"),
      fsMod: { readdirSync: () => { throw new Error("ENOENT"); } },
      ...extra,
    }).getStatus();
  };

  const known = await statusWith();
  assert.deepEqual(known.cards, []);
  assert.equal(known.activeCardIntegrated, false);

  const software = await statusWith({ getGPUFeatureStatus: () => ({ gpu_compositing: "disabled_software" }) });
  assert.equal(software.activeCardIntegrated, null);

  const unknown = await statusWith({ getAppMetrics: () => [] });
  assert.equal(unknown.activeCardIntegrated, null);
});

test("external GPU kills (killed/oom/SIGTERM/SIGKILL) never drop the chosen card while real crashes still fall back", () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();
  let clock = 20_000;

  try {
    store.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
      now: () => clock,
    });
    const ctrl = createGraphicsController({
      stateStore: store,
      startupResult: boot,
      platform: "linux",
      now: () => clock,
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
    });

    // Simulate 8 earlyoom / external kills at startup: must NEVER count against the chosen card.
    const externalDeaths = [
      { reason: "killed", exitCode: 15 },
      { reason: "killed", exitCode: 143 },
      { reason: "killed", exitCode: 9 },
      { reason: "killed", exitCode: 137 },
      { reason: "oom", exitCode: 137 },
      { reason: "abnormal-exit", exitCode: 15 },
      { reason: "abnormal-exit", exitCode: 9 },
      { reason: "killed", exitCode: 15 },
    ];
    for (const death of externalDeaths) {
      clock += 500;
      const res = ctrl.noteGpuCrash(death);
      assert.equal(res.reverted, false);
      assert.equal(res.externalTermination, true);
    }
    assert.equal(ctrl.didRevertOnCrash(), false);
    assert.equal(store.load().selectedCardId, cards[0].id);
    assert.equal(store.load().fallbackNotice, null);

    // Two real crashes afterward STILL trigger fallback cleanly.
    clock += 1_000;
    assert.equal(ctrl.noteGpuCrash({ reason: "crashed", exitCode: 11 }).reverted, false);
    clock += 1_000;
    const secondCrash = ctrl.noteGpuCrash({ reason: "crashed", exitCode: 11 });
    assert.equal(secondCrash.reverted, true);
    assert.equal(ctrl.didRevertOnCrash(), true);
    assert.equal(store.load().selectedCardId, cards[1].id);
    assert.equal(store.load().fallbackNotice?.cardId, cards[0].id);
    assert.equal(store.load().fallbackNotice?.reason, "startup_gpu_crash");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Automatic uses the dedicated card by default, falls back to built-in for that start on 2 real crashes, and tries dedicated again next start", async () => {
  const tmp = makeTempDir();
  const store = createGraphicsStateStore(path.join(tmp, "lens-graphics.json"));
  const cards = sampleTwoCards();
  let clock = 50_000;

  try {
    // 1. Fresh Automatic start selects the dedicated RTX card.
    const boot1 = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
      now: () => clock,
    });
    assert.equal(boot1.appliedCard?.id, cards[0].id);
    assert.equal(boot1.state.selectedCardId, AUTO_CARD_ID);
    assert.equal(boot1.state.tryingFromAuto, true);

    // 2. Two real GPU crashes fall back for the next start ONLY without forgetting Automatic.
    const ctrl1 = createGraphicsController({
      stateStore: store,
      startupResult: boot1,
      platform: "linux",
      now: () => clock,
    });
    assert.equal(ctrl1.noteGpuCrash({ reason: "crashed", exitCode: 11 }).reverted, false);
    clock += 1_000;
    assert.equal(ctrl1.noteGpuCrash({ reason: "crashed", exitCode: 11 }).reverted, true);
    assert.equal(store.load().selectedCardId, AUTO_CARD_ID);
    assert.equal(store.load().skipDedicatedOnce, true);
    assert.equal(store.load().fallbackNotice?.forThisStartOnly, true);

    // 3. Relaunch runs on the built-in card, logs why chosen != active, and clears skipDedicatedOnce.
    clock += 2_000;
    const boot2 = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
      now: () => clock,
    });
    assert.equal(boot2.appliedCard?.id, cards[1].id);
    assert.equal(boot2.fallbackForThisStart, true);
    assert.equal(store.load().selectedCardId, AUTO_CARD_ID);
    assert.equal(store.load().skipDedicatedOnce, false);
    assert.equal(boot2.state.fallbackNotice?.forThisStartOnly, true);

    const startupLogs = [];
    const ctrl2 = createGraphicsController({
      stateStore: store,
      startupResult: boot2,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x1002, deviceId: 0x13c0, active: true }],
        auxAttributes: { glRenderer: "ANGLE (AMD, AMD Radeon Graphics, OpenGL 4.6)" },
      }),
    });
    await handleGraphicsPainted(ctrl2, {
      renderer: "ANGLE (AMD, AMD Radeon Graphics, OpenGL 4.6)",
      tellLogs: (entry) => startupLogs.push(entry),
    });
    const startLine = startupLogs.find((e) => e.event === "lens.graphics.startup");
    assert.ok(startLine);
    assert.equal(startLine.data.chosenCardName, "Automatic");
    assert.equal(startLine.data.activeCardName, "AMD Radeon");
    assert.equal(startLine.data.differs, true);
    assert.equal(startLine.data.reason, "startup_gpu_crash");

    // 4. The start AFTER the fallback automatically tries the dedicated card again!
    clock += 5_000;
    const boot3 = prepareStartupGraphicsSelection({
      stateStore: store,
      cards,
      platform: "linux",
      env: {},
      now: () => clock,
    });
    assert.equal(boot3.appliedCard?.id, cards[0].id);
    assert.equal(boot3.fallbackForThisStart, false);
    assert.equal(boot3.state.selectedCardId, AUTO_CARD_ID);

    // 5. Same Automatic -> high-performance rule holds on Windows, and hand-chosen built-in still wins.
    const winStore = createGraphicsStateStore(path.join(tmp, "win-graphics.json"));
    const winCards = parseWindowsVideoControllers(
      JSON.stringify([
        { Name: "NVIDIA GeForce RTX 5060 Ti", QwMemorySize: 17179869184, PNPDeviceID: "PCI\\VEN_10DE&DEV_2D04\\4&1&0&0008" },
        { Name: "AMD Radeon(TM) Graphics", AdapterRAM: 536870912, PNPDeviceID: "PCI\\VEN_1002&DEV_13C0\\4&2&0&0000" },
      ]),
    );
    const winAutoSwitches = new Map();
    const winAutoBoot = prepareStartupGraphicsSelection({
      stateStore: winStore,
      cards: winCards,
      platform: "win32",
      env: {},
      getSwitchValue: (k) => winAutoSwitches.get(k) || "",
      appendSwitch: (k, v) => winAutoSwitches.set(k, v === undefined ? "" : v),
    });
    assert.equal(winAutoBoot.appliedCard?.id, winCards[0].id);
    assert.equal(winAutoSwitches.has("force_high_performance_gpu"), true);

    // Hand-choosing built-in overrides Automatic.
    winStore.save({ selectedCardId: winCards[1].id, selectedCardName: winCards[1].shortName });
    const winManualSwitches = new Map();
    const winManualBoot = prepareStartupGraphicsSelection({
      stateStore: winStore,
      cards: winCards,
      platform: "win32",
      env: {},
      getSwitchValue: (k) => winManualSwitches.get(k) || "",
      appendSwitch: (k, v) => winManualSwitches.set(k, v === undefined ? "" : v),
    });
    assert.equal(winManualBoot.appliedCard?.id, winCards[1].id);
    assert.equal(winManualSwitches.has("force_low_power_gpu"), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pre-paint external kill preserves chosen card across unpainted restart while keeping real incomplete-start guard", () => {
  const tmp = makeTempDir();
  const stateStore = createGraphicsStateStore(path.join(tmp, "state.json"));
  const cards = sampleTwoCards();

  try {
    // Manual discrete card killed before first paint -> recovery restart preserves selection.
    stateStore.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot1 = prepareStartupGraphicsSelection({ stateStore, cards, platform: "linux", env: {} });
    assert.equal(boot1.appliedCard?.id, cards[0].id);
    assert.equal(stateStore.load().tryingCardId, cards[0].id);

    const ctrl1 = createGraphicsController({ stateStore, startupResult: boot1, platform: "linux" });
    const killRes = ctrl1.noteGpuCrash({ reason: "killed", exitCode: 15 });
    assert.equal(killRes.externalTermination, true);
    assert.equal(stateStore.load().tryingCardId, null);
    assert.equal(stateStore.load().selectedCardId, cards[0].id);

    // Next start after unpainted recovery restart keeps the manual card and arms a fresh trial marker.
    const boot2 = prepareStartupGraphicsSelection({ stateStore, cards, platform: "linux", env: {} });
    assert.equal(boot2.appliedCard?.id, cards[0].id);
    assert.equal(boot2.revertedOnStartup, false);
    assert.equal(stateStore.load().tryingCardId, cards[0].id);

    // If that next start truly dies before painting without an external kill, Guard A still reverts it.
    const boot3 = prepareStartupGraphicsSelection({ stateStore, cards, platform: "linux", env: {} });
    assert.equal(boot3.revertedOnStartup, true);
    assert.equal(boot3.appliedCard?.id, cards[1].id);
    assert.equal(boot3.state.fallbackNotice?.reason, "previous_start_incomplete");

    // If a real crash follows an external kill in the same pre-paint start, Guard A is re-armed.
    stateStore.save({ selectedCardId: cards[0].id, selectedCardName: cards[0].shortName });
    const boot4 = prepareStartupGraphicsSelection({ stateStore, cards, platform: "linux", env: {} });
    const ctrl4 = createGraphicsController({ stateStore, startupResult: boot4, platform: "linux" });
    ctrl4.noteGpuCrash({ reason: "killed", exitCode: 15 });
    assert.equal(stateStore.load().tryingCardId, null);
    ctrl4.noteGpuCrash({ reason: "crashed", exitCode: 11 });
    assert.equal(stateStore.load().tryingCardId, cards[0].id);
    const boot5 = prepareStartupGraphicsSelection({ stateStore, cards, platform: "linux", env: {} });
    assert.equal(boot5.revertedOnStartup, true);
    assert.equal(boot5.appliedCard?.id, cards[1].id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("startup graphics log preserves original chosen card name across Guard A and Guard B fallbacks", async () => {
  const tmp = makeTempDir();
  const stateStore = createGraphicsStateStore(path.join(tmp, "state.json"));
  const cards = sampleTwoCards();

  try {
    // Guard A: previous start left tryingCardId for manual NVIDIA -> reverts to AMD, logs NVIDIA as chosen.
    stateStore.save({
      selectedCardId: cards[0].id,
      selectedCardName: cards[0].shortName,
      tryingCardId: cards[0].id,
      tryingCardName: cards[0].shortName,
      tryingFromAuto: false,
      tryingStartedAt: 1000,
    });
    const guardABoot = prepareStartupGraphicsSelection({
      stateStore,
      cards,
      platform: "linux",
      env: {},
    });
    assert.equal(guardABoot.revertedOnStartup, true);
    const guardALogs = [];
    const guardACtrl = createGraphicsController({
      stateStore,
      startupResult: guardABoot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x1002, deviceId: 0x13c0, active: true }],
        auxAttributes: { glRenderer: "ANGLE (AMD, AMD Radeon Graphics, OpenGL 4.6)" },
      }),
    });
    await handleGraphicsPainted(guardACtrl, {
      renderer: "ANGLE (AMD, AMD Radeon Graphics, OpenGL 4.6)",
      tellLogs: (entry) => guardALogs.push(entry),
    });
    const guardALine = guardALogs.find((e) => e.event === "lens.graphics.startup");
    assert.ok(guardALine);
    assert.equal(guardALine.data.chosenCardId, cards[0].id);
    assert.equal(guardALine.data.chosenCardName, cards[0].shortName);
    assert.equal(guardALine.data.activeCardName, "AMD Radeon");
    assert.equal(guardALine.data.differs, true);
    assert.equal(guardALine.data.reason, "previous_start_incomplete");

    // Guard B: chosen NVIDIA card removed leaving only AMD -> reverts to Automatic, logs NVIDIA as chosen.
    stateStore.save({
      selectedCardId: cards[0].id,
      selectedCardName: cards[0].shortName,
    });
    const guardBBoot = prepareStartupGraphicsSelection({
      stateStore,
      cards: [cards[1]],
      platform: "linux",
      env: {},
    });
    assert.equal(guardBBoot.revertedOnStartup, true);
    assert.equal(guardBBoot.state.fallbackNotice?.reason, "card_missing");
    const guardBLogs = [];
    const guardBCtrl = createGraphicsController({
      stateStore,
      startupResult: guardBBoot,
      platform: "linux",
      getGPUFeatureStatus: () => ({ gpu_compositing: "enabled" }),
      getGPUInfo: async () => ({
        gpuDevice: [{ vendorId: 0x1002, deviceId: 0x13c0, active: true }],
        auxAttributes: { glRenderer: "ANGLE (AMD, AMD Radeon Graphics, OpenGL 4.6)" },
      }),
    });
    await handleGraphicsPainted(guardBCtrl, {
      renderer: "ANGLE (AMD, AMD Radeon Graphics, OpenGL 4.6)",
      tellLogs: (entry) => guardBLogs.push(entry),
    });
    const guardBLine = guardBLogs.find((e) => e.event === "lens.graphics.startup");
    assert.ok(guardBLine);
    assert.equal(guardBLine.data.chosenCardId, cards[0].id);
    assert.equal(guardBLine.data.chosenCardName, cards[0].shortName);
    assert.equal(guardBLine.data.activeCardName, "AMD Radeon");
    assert.equal(guardBLine.data.differs, true);
    assert.equal(guardBLine.data.reason, "card_missing");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Windows classifier separates modern AMD/Intel integrated GPUs from discrete cards while keeping discrete Arc and RX", () => {
  // AMD Radeon 780M Graphics (integrated) + NVIDIA RTX -> two distinct choices, Automatic picks RTX.
  const amdRtx = parseWindowsVideoControllers(
    JSON.stringify([
      { Name: "AMD Radeon 780M Graphics", AdapterRAM: 536870912, PNPDeviceID: "PCI\\VEN_1002&DEV_15BF\\1" },
      { Name: "NVIDIA GeForce RTX 4070 Laptop GPU", QwMemorySize: 8589934592, PNPDeviceID: "PCI\\VEN_10DE&DEV_2820\\1" },
    ]),
  );
  assert.equal(amdRtx.find((c) => /780m/i.test(c.name))?.integrated, true);
  assert.equal(amdRtx.find((c) => /rtx/i.test(c.name))?.integrated, false);
  const amdRtxChoices = buildSelectableChoices(amdRtx, { platform: "win32" });
  assert.equal(amdRtxChoices.length, 2);
  assert.equal(pickAutomaticCard(amdRtxChoices)?.name, "NVIDIA GeForce RTX 4070 Laptop GPU");

  // Intel Arc 140V GPU (integrated) + NVIDIA RTX -> two distinct choices, Automatic picks RTX.
  const arc140vRtx = parseWindowsVideoControllers(
    JSON.stringify([
      { Name: "Intel(R) Arc(TM) 140V GPU", AdapterRAM: 134217728, PNPDeviceID: "PCI\\VEN_8086&DEV_64A0\\1" },
      { Name: "NVIDIA GeForce RTX 4060 Laptop GPU", QwMemorySize: 8589934592, PNPDeviceID: "PCI\\VEN_10DE&DEV_28A0\\1" },
    ]),
  );
  assert.equal(arc140vRtx.find((c) => /140v/i.test(c.name))?.integrated, true);
  assert.equal(arc140vRtx.find((c) => /rtx/i.test(c.name))?.integrated, false);
  const arc140vChoices = buildSelectableChoices(arc140vRtx, { platform: "win32" });
  assert.equal(arc140vChoices.length, 2);
  assert.equal(pickAutomaticCard(arc140vChoices)?.name, "NVIDIA GeForce RTX 4060 Laptop GPU");

  // Genuine discrete Intel Arc (A770, B580, Pro A60) and AMD RX remain discrete alongside integrated GPUs.
  const discreteMix = parseWindowsVideoControllers(
    JSON.stringify([
      { Name: "Intel(R) Arc(TM) Graphics", AdapterRAM: 134217728, PNPDeviceID: "PCI\\VEN_8086&DEV_7D55\\1" },
      { Name: "Intel(R) Arc(TM) A770 Graphics", QwMemorySize: 17179869184, PNPDeviceID: "PCI\\VEN_8086&DEV_56A0\\1" },
      { Name: "Intel(R) Arc(TM) B580 Graphics", QwMemorySize: 12884901888, PNPDeviceID: "PCI\\VEN_8086&DEV_E20B\\1" },
      { Name: "Intel(R) Arc(TM) Pro A60", QwMemorySize: 12884901888, PNPDeviceID: "PCI\\VEN_8086&DEV_56B3\\1" },
      { Name: "AMD Radeon RX 7600M XT", QwMemorySize: 8589934592, PNPDeviceID: "PCI\\VEN_1002&DEV_7480\\1" },
    ]),
  );
  assert.equal(discreteMix.find((c) => c.name === "Intel(R) Arc(TM) Graphics")?.integrated, true);
  assert.equal(discreteMix.find((c) => /A770/.test(c.name))?.integrated, false);
  assert.equal(discreteMix.find((c) => /B580/.test(c.name))?.integrated, false);
  assert.equal(discreteMix.find((c) => /Pro A60/.test(c.name))?.integrated, false);
  assert.equal(discreteMix.find((c) => /RX 7600M XT/.test(c.name))?.integrated, false);
});
