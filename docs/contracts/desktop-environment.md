# Desktop environment and Electron profile

Lens's private application profile must not become the desktop configuration
of an application opened from Lens.

## Invariants

1. `LENS_ELECTRON_USER_DATA_DIR`, when nonempty, selects Electron's private
   `userData` and `sessionData` directories. It is resolved and created before
   readiness, session creation, or window creation. A filesystem error is fatal;
   startup must not silently fall back to a shared profile.
2. Without that override, Electron keeps its normal profile-path behavior.
   This setting does not change `LENS_DATA_HOME`, Lens's backend data, or any
   inherited XDG variable.
3. A launcher isolates Electron through this explicit profile setting, not by
   replacing `XDG_CONFIG_HOME` for the entire application. Desktop XDG settings
   remain inherited by Electron, its Python bridge, and external-application
   dispatch. Neither a browser nor a file opener is hardcoded.
4. The explicit external web-link IPC remains restricted to HTTP and HTTPS.
   Profile isolation does not grant new URL schemes or external-open authority.
5. A launcher changing to this mechanism retains the existing profile directory;
   it must not silently switch profiles or discard cookies, local storage, or
   browser-guest partitions. For the daily file-based Electron entrypoint, the
   retained directory is `$LENS_DATA_HOME/xdg-config/Electron`.

## Enforcement

`electron/main.cjs` configures the two profile paths before creating host
services. `electron/userDataIsolation.test.cjs` executes that entrypoint with
mocked desktop boundaries and checks early path selection, inherited environment,
Python handoff, and the external-open scheme boundary without launching apps.

The operator's release launcher is maintained outside this repository. Its
reviewed successor must pass the profile setting and preserve inherited desktop
XDG variables when creating the user service. Applying that successor or
restarting the installed Lens is an operator action, not part of a test run.
