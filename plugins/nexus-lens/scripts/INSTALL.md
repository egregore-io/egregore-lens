# Lens plugin 0.2.2 on Nexus 0.3.2

Use the Linux x64 archive and checksum together. With the local daemon running,
open a shell in their directory. For a fresh installation run

```sh
pkg="$PWD/nexus-lens-0.2.2-linux-x64.tar.gz"
sha256sum -c "$pkg.sha256" && nexus plugins add "$pkg" --sha256 "$(cut -d' ' -f1 "$pkg.sha256")" --no-enable
nexus plugins enable lens
nexus plugins list
```

To update an enabled installation, use the same package path and run

```sh
sha256sum -c "$pkg.sha256" && nexus plugins upgrade lens "$pkg" --sha256 "$(cut -d' ' -f1 "$pkg.sha256")"
```

Use `nexus plugins disable lens` to switch it off and `nexus plugins enable lens`
to switch it back on. The database stays in `lens-bridge/lens.db` under the Nexus home.

Run `./remove-lens` for removal with a data notice. This keeps the database,
as does ordinary `nexus plugins remove lens`. Reinstalling reuses the database.
Explicit `--purge-data` on the Nexus removal command deletes the state directory.
The old Lens discussion archive is separate. This plugin does not import it.
