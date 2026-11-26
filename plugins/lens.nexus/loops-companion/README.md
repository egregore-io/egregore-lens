# Nexus Loops daemon companion

The companion runs the portable loop scheduler while the local Nexus daemon is available. It can run with Lens closed. Plugin-owned Linux timers and services operate independently.

## Install on a systemd user manager

Run as the account that owns Nexus. Python 3.10+ and an installed `nexus` CLI on PATH are required. From the Lens checkout, run

```sh
python3 plugins/lens.nexus/loops-companion/install.py --systemd
```

The installer copies the runtime into `~/.local/share/nexus/loops-companion/` and installs a companion service and a `nexus-daemon.service.d/70-lens-nexus-loops.conf` drop-in in the user unit directory. It reloads the user manager. If Nexus is running it starts the companion immediately. The drop-in starts it on subsequent daemon boots. Installation captures the current CLI directory, `NEXUS_HOME`, and `XDG_STATE_HOME`. Re-run the installer after moving the CLI or changing those paths.

Installation and removal check all managed destinations before changing files or services. If an upgrade is interrupted after that check, rerun the installer from the desired release archive to restore its files.

Verify the attachment with

```sh
systemctl --user is-active lens-nexus-loops-companion.service
```

## Other supervisors

Install the standalone payload with

```sh
python3 plugins/lens.nexus/loops-companion/install.py
```

Register the following long-lived command with the supervisor that launches Nexus. On Windows use the account's Python 3.10+ executable and expand the profile path.

```sh
python3 -I "$HOME/.local/share/nexus/loops-companion/start.py"
```

The process waits for an authenticated daemon query to succeed. A different daemon boot or a lost endpoint retires the scheduler and stops its running commands. After Nexus returns it reacquires the worker lease. Concurrent companion processes cannot execute the same loops. The data directory is `$XDG_STATE_HOME/nexus-loops/in-process/`, defaulting to `~/.local/state/nexus-loops/in-process/`.

## Rollback

For systemd, run

```sh
python3 "$HOME/.local/share/nexus/loops-companion/install.py" --systemd --remove
```

For another supervisor, stop and unregister its command, then run

```sh
python3 "$HOME/.local/share/nexus/loops-companion/install.py" --remove
```

Rollback preserves loop manifests, history and Nexus source registrations. Existing native loop services continue running.
