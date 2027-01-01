# Windows 11 Release Build and Proof Guide

End-to-end steps to build, verify, lock, tag, publish, and roll back a Windows x64 Lens canary release on a standard Windows 11 machine.

## Prerequisites

- Visual Studio Build Tools (`vcvars64.bat`, LLVM `libclang`)
- Static OpenSSL (`C:\OpenSSL-Win64\lib\VC\x64\MT`)
- Rust toolchain (`x86_64-pc-windows-msvc`), Node.js 22+, NSIS 3.10 (`makensis.exe`)
- Locked `nexus-sdk.zip` matching `pythonSdk.sourceCommit` in `nexus-version-lock.json`
- Matching `pactree` wheel (`cp313-win_amd64`) and base Windows Nexus runtime directory containing the required sentinel files (`PACT-MEMORY-COMMIT`, `plugins/known-bundled-digests.json`, `acp/SHA256SUMS`, `acp/manifest.json`)
- Clean Windows 11 user account (Session 1, `LeastPrivilege`) with OpenCode CLI on `PATH` for upgrade proof

## 1. Version Bump & Public Source Check

1. Bump Nexus with `scripts/nexus-version` and confirm `./scripts/check release-identity` passes.
2. Bump Lens `package.json`, `package-lock.json`, and `nexus-version-lock.json` (`lensVersion`, `nexusVersion`, keeping `minNexusVersion` compatible with the prior live daemon version). Leave `pythonSdk` and `linuxX64Release` unchanged unless staging a new Linux release.
3. Verify the local release commits match the public trees before tagging.

## 2. Build

```powershell
# Build nexus.exe and nexus-tray.exe from a clean checkout matching the full 40-char SHA.
# Uses an explicit cargo --target-dir and writes SHA256SUMS, SOURCE-COMMIT, and NEXUS-VERSION.
.\scripts\windows\build-nexus-binaries.ps1 `
  -NexusRepo C:\src\egregore-nexus `
  -NexusCommit <full-40-char-nexus-sha> `
  -OutDir C:\stage\bin

# Stage into a fresh, non-overlapping runtime directory. Verifies build SHA256SUMS and binary
# version, preserves required sentinels, rejects foreign provider executables, and regenerates
# runtime-bin-sha256.txt and SHA256SUMS.
.\scripts\windows\stage-nexus-runtime.ps1 `
  -BaseRuntimeDir C:\base\runtime `
  -BinDir C:\stage\bin `
  -OutRuntimeDir C:\stage\runtime-new `
  -NexusVersion <nexus-version> `
  -SourceCommit <full-40-char-public-nexus-sha>

# Run history gate and build the exact non-trial x64 NSIS installer.
# Pass -RunNpmCi on fresh checkouts. Refuses to run when LENS_TRIAL_BUILD is set.
.\scripts\windows\build-lens-installer.ps1 `
  -LensRepo C:\src\egregore-lens `
  -RuntimeDir C:\stage\runtime-new `
  -NexusSdkZip C:\stage\nexus-sdk.zip `
  -PactreeWheel C:\stage\pactree-0.1.0-cp313-cp313-win_amd64.whl `
  -MakeNsis C:\tools\nsis\nsis-3.10\makensis.exe `
  -RunNpmCi
```

## 3. Normal-User Upgrade Proof Checklist

Always run in an interactive Session 1 user session (`LeastPrivilege`), never an elevated SSH session.

```powershell
# Phase 1 creates a unique fresh WorkDir, checks task XML, Gateway health, preserved
# (agent_id, name) rows, correlated OpenCode reply after confirmed Lens exit, and owned
# standalone prior-version daemon upgrade. OpenCode on PATH is mandatory.
.\scripts\windows\verify-upgrade-proof.ps1 `
  -Phase 1 `
  -OldSetup C:\test\Egregore_Lens-<prev>-win32-x64-setup.exe `
  -NewSetup C:\test\Egregore_Lens-<new>-win32-x64-setup.exe `
  -ExpectedNewVersion <nexus-version>

# Reboot and run Phase 2 with the exact -WorkDir printed by Phase 1.
Restart-Computer -Force
.\scripts\windows\verify-upgrade-proof.ps1 -Phase 2 -WorkDir <WorkDir-from-Phase-1>
```

Both phases append automatically to `<WorkDir>\final-proof.log` (flushed in `finally` even on failure).

Negative checks built into the scripts:
- `stage-nexus-runtime.ps1` refuses pre-existing or overlapping output paths, missing sentinels, or mismatched binary hashes/versions.
- `build-nexus-binaries.ps1` refuses short SHAs, mismatched `HEAD`, or dirty checkouts.
- `build-lens-installer.ps1` refuses `LENS_TRIAL_BUILD`, stale artifacts, or non-matching filenames.
- `verify-upgrade-proof.ps1` refuses Session 0, pre-existing Phase 1 `WorkDir`, missing OpenCode, missing Phase 1 state, user mismatch, un-rebooted OS, foreign tasks/processes, or incomplete uninstall.

Also verify interactively from the tray icon before shipping:
- `Quit Nexus` while an agent works shows `Keep Nexus running` (default), `Quit when they are done`, and `Quit now`.
- `Quit Nexus` while idle still asks for confirmation (`Keep Nexus running` default, `Quit now`).

Note: durable agent verification reads `(agent_id, name)` rows directly from `%USERPROFILE%\.nexus\nexus.db` (`nexus --json agents list` only lists active session members).

## 4. Lock Checksums, Tag, Publish & Rollback

1. Update `win32X64Release` in `nexus-version-lock.json` on `nightly` / `main`: move the previous entry into `acceptedReleases`, set `lensVersion`, public `sourceCommit`, `checksumsSha256`, `acpChecksumsSha256`, `acpManifestSha256`, `pactreePythonAbi`, `pactreeContentsSha256`, and `binarySha256`. Before the Windows installer is built, set `"installerSha256": null` (never carry over a previous release's installer hash). Nothing is published while `installerSha256` is `null`. Run `node --test scripts/setup-dev.test.mjs`.
2. After building and verifying `Egregore_Lens-<ver>-win32-x64-setup.exe`, record its real `installerSha256` in `nexus-version-lock.json` in a small follow-up pull request of its own.
3. Tag `v<ver>-canary.1` on the exact public Lens commit only after proof is green and approved (and `installerSha256` is populated).
4. Upload `Egregore_Lens-<ver>-win32-x64-setup.exe` and its basename-only `.sha256` (`<sha256>  <filename>`) with release notes listing both exact public commits, installer SHA-256, and known caveats (e.g., unsigned SmartScreen prompt).
5. Rollback: keep the prior `acceptedReleases` entry valid in `nexus-version-lock.json`, mark or remove the bad release asset, and reinstall the previous setup executable (user data in `%USERPROFILE%\.nexus\nexus.db` stays intact).
