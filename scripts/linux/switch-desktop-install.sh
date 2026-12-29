#!/usr/bin/env bash
set -euo pipefail

# Reversible Linux desktop migration between a checkout-based launch setup and
# a packaged Egregore Lens (.deb or .AppImage), reusing an existing data folder
# in place (zero files copied, moved, or deleted inside --data-home).
#
# Usage:
#   switch-desktop-install.sh install --package <file.deb|file.AppImage> \
#     --data-home <dir> [--user-data-dir <dir>] [--service-unit <unit>] \
#     [--backup-dir <dir>] [--icon <png>] [--no-launch]
#   switch-desktop-install.sh rollback --backup <backup-dir> [--no-launch]

usage() {
  cat <<'EOF'
Usage:
  switch-desktop-install.sh install --package <path.deb|path.AppImage> --data-home <dir> [--user-data-dir <dir>] [--service-unit <unit>] [--backup-dir <dir>] [--icon <png>] [--no-launch]
  switch-desktop-install.sh rollback --backup <backup-dir> [--no-launch]
EOF
}

die() {
  echo "switch-desktop-install: $*" >&2
  exit 1
}

# Query dpkg state of egregore-lens. Prints "present" or "absent" to stdout;
# aborts via die() if dpkg-query is missing or returns an unexpected error/state.
deb_package_state() {
  command -v dpkg-query >/dev/null 2>&1 || die "dpkg-query is required for .deb operations"
  local out="" err="" err_file rc=0
  err_file="$(mktemp)"
  out="$(LC_ALL=C LANGUAGE= dpkg-query -W -f='${Status}\n' egregore-lens 2>"$err_file")" || rc=$?
  err="$(cat "$err_file")"
  rm -f "$err_file"
  if [[ "$rc" -ne 0 ]]; then
    if [[ "$rc" -eq 1 && "$err" == *"no packages found"* ]]; then
      printf 'absent\n'
      return 0
    fi
    die "dpkg-query failed checking egregore-lens (exit $rc): ${err:-no output}"
  fi
  local state="${out##* }"
  case "$state" in
    not-installed|config-files)
      printf 'absent\n'
      ;;
    installed|unpacked|half-installed|half-configured|triggers-awaited|triggers-pending)
      printf 'present\n'
      ;;
    *)
      die "unrecognized dpkg state for egregore-lens: $out"
      ;;
  esac
}

CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
DATA_XDG="${XDG_DATA_HOME:-$HOME/.local/share}"
STATE_XDG="${XDG_STATE_HOME:-$HOME/.local/state}"
LOCAL_BIN="$HOME/.local/bin"
USER_APPS="$DATA_XDG/applications"
USER_ICONS="$DATA_XDG/icons/hicolor/512x512/apps"
USER_AUTOSTART="$CONFIG_HOME/autostart"
LAUNCHER_ENV_DIR="$CONFIG_HOME/egregore-lens"
LAUNCHER_ENV_FILE="$LAUNCHER_ENV_DIR/launcher.env"
APPIMAGE_INSTALL_DIR="$DATA_XDG/egregore-lens"
APPIMAGE_DEST="$APPIMAGE_INSTALL_DIR/Egregore_Lens.AppImage"
APPIMAGE_TRAY_BIN="$APPIMAGE_INSTALL_DIR/bin/nexus-tray"
TRAY_AUTOSTART_FILE="$USER_AUTOSTART/egregore-nexus-tray.desktop"

# Move a shadowing file into backup (recorded in backed-up.tsv).
backup_file() {
  local src="$1"
  local rel="$2"
  local backup_root="$3"
  local list_file="$4"
  if [[ -e "$src" || -L "$src" ]]; then
    local dst="$backup_root/files/$rel"
    mkdir -p "$(dirname "$dst")" || die "failed to create backup directory for $src"
    mv -- "$src" "$dst" || die "failed to move $src to backup $dst"
    printf '%s\t%s\n' "$rel" "$src" >> "$list_file" || die "failed to record backup for $src"
  fi
}

# Copy a file into backup while leaving the live original IN PLACE (e.g. tray
# autostart entry so packaged Lens preserves Hidden=true / unmanaged ownership).
snapshot_file_in_place() {
  local src="$1"
  local rel="$2"
  local backup_root="$3"
  local list_file="$4"
  local dst="$backup_root/files/$rel"
  mkdir -p "$(dirname "$dst")" || die "failed to create backup directory for $src"
  cp -a -- "$src" "$dst" || die "failed to snapshot $src to backup $dst"
  printf '%s\t%s\n' "$rel" "$src" >> "$list_file" || die "failed to record backup for $src"
}

write_manifest() {
  local manifest_path="$1"
  local kind="$2"
  local data_home_abs="$3"
  local user_data_abs="$4"
  local service_unit="$5"
  local installed_exec="$6"
  local installed_icon="$7"
  local backup_complete="$8"
  local env_written="$9"
  local package_installed="${10}"
  local had_prior_tray_autostart="${11}"
  local had_prior_tray_bin="${12}"
  local tmp_manifest="${manifest_path}.tmp.$$"
  cat > "$tmp_manifest" <<EOF
PACKAGE_KIND=$kind
DATA_HOME=$data_home_abs
USER_DATA_DIR=$user_data_abs
SERVICE_UNIT=$service_unit
INSTALLED_EXEC=$installed_exec
INSTALLED_ICON=$installed_icon
BACKUP_COMPLETE=$backup_complete
ENV_WRITTEN=$env_written
PACKAGE_INSTALLED=$package_installed
HAD_PRIOR_TRAY_AUTOSTART=$had_prior_tray_autostart
HAD_PRIOR_TRAY_BIN=$had_prior_tray_bin
EOF
  mv -f "$tmp_manifest" "$manifest_path"
}

cmd_install() {
  local pkg="" data_home="" user_data_dir="" service_unit="" backup_dir="" icon_src=""
  local no_launch=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --package) pkg="${2:-}"; shift 2 ;;
      --data-home) data_home="${2:-}"; shift 2 ;;
      --user-data-dir) user_data_dir="${2:-}"; shift 2 ;;
      --service-unit) service_unit="${2:-}"; shift 2 ;;
      --backup-dir) backup_dir="${2:-}"; shift 2 ;;
      --icon) icon_src="${2:-}"; shift 2 ;;
      --no-launch) no_launch=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1" ;;
    esac
  done

  [[ -n "$pkg" ]] || die "--package is required"
  [[ -f "$pkg" ]] || die "package not found: $pkg"
  [[ -n "$data_home" ]] || die "--data-home is required"
  [[ -d "$data_home" ]] || die "data-home directory does not exist: $data_home"

  local pkg_abs data_home_abs user_data_abs=""
  pkg_abs="$(realpath "$pkg")"
  data_home_abs="$(realpath "$data_home")"
  [[ "$data_home_abs" != *$'\n'* ]] || die "--data-home must not contain newlines"
  if [[ -n "$user_data_dir" ]]; then
    user_data_abs="$(realpath -m "$user_data_dir")"
    [[ "$user_data_abs" != *$'\n'* ]] || die "--user-data-dir must not contain newlines"
  fi

  local kind="" installed_exec=""
  case "$pkg_abs" in
    *.deb) kind="deb"; installed_exec="/usr/bin/egregore-lens" ;;
    *.AppImage) kind="appimage"; installed_exec="$APPIMAGE_DEST" ;;
    *) die "unsupported package type (expected .deb or .AppImage): $pkg_abs" ;;
  esac

  # Refuse to run over an already-installed or unpacked Debian package before
  # mutating any user files, so rollback can never remove a pre-existing package.
  if [[ "$kind" == "deb" ]]; then
    local pre_deb_state
    pre_deb_state="$(deb_package_state)"
    if [[ "$pre_deb_state" == "present" ]]; then
      die "egregore-lens Debian package is already installed; upgrade directly with apt-get install instead of switch-desktop-install.sh"
    fi
  fi

  if [[ -z "$backup_dir" ]]; then
    backup_dir="$STATE_XDG/egregore-lens-switch-backup/$(date +%Y%m%d-%H%M%S)"
  fi
  [[ ! -e "$backup_dir" ]] || die "refusing to overwrite existing backup directory: $backup_dir"
  mkdir -p "$backup_dir/files"
  local backed_up_list="$backup_dir/backed-up.tsv"
  local manifest_path="$backup_dir/manifest.env"
  : > "$backed_up_list"

  local had_prior_tray_autostart=0
  local had_prior_tray_bin=0

  # Write manifest BEFORE mutating any user files so any mid-install failure
  # remains cleanly recoverable via `rollback --backup <backup_dir>`.
  write_manifest "$manifest_path" "$kind" "$data_home_abs" "$user_data_abs" "$service_unit" "$installed_exec" "0" "0" "0" "0" "0" "0"

  if [[ -n "$service_unit" ]] && command -v systemctl >/dev/null 2>&1; then
    if systemctl --user is-active --quiet "$service_unit" 2>/dev/null; then
      systemctl --user stop "$service_unit" || true
    fi
  fi

  # Snapshot prior tray autostart/binary IN PLACE so packaged Lens respects
  # existing user opt-outs (Hidden=true / X-GNOME-Autostart-enabled=false) and
  # unmanaged entries during active use, while rollback can still restore them.
  if [[ -e "$TRAY_AUTOSTART_FILE" || -L "$TRAY_AUTOSTART_FILE" ]]; then
    snapshot_file_in_place "$TRAY_AUTOSTART_FILE" "autostart/egregore-nexus-tray.desktop" "$backup_dir" "$backed_up_list"
    had_prior_tray_autostart=1
  fi
  if [[ "$kind" == "appimage" ]] && [[ -e "$APPIMAGE_TRAY_BIN" || -L "$APPIMAGE_TRAY_BIN" ]]; then
    snapshot_file_in_place "$APPIMAGE_TRAY_BIN" "appimage/bin/nexus-tray" "$backup_dir" "$backed_up_list"
    had_prior_tray_bin=1
  fi

  # Move shadowing user-level desktop entries, launcher env, and CLI shims to backup.
  backup_file "$USER_APPS/egregore-lens.desktop" "applications/egregore-lens.desktop" "$backup_dir" "$backed_up_list"
  backup_file "$LAUNCHER_ENV_FILE" "config/launcher.env" "$backup_dir" "$backed_up_list"
  if [[ "$kind" == "deb" ]]; then
    backup_file "$LOCAL_BIN/lens" "bin/lens" "$backup_dir" "$backed_up_list"
    backup_file "$LOCAL_BIN/lens-cmd" "bin/lens-cmd" "$backup_dir" "$backed_up_list"
    backup_file "$LOCAL_BIN/lens-cli" "bin/lens-cli" "$backup_dir" "$backed_up_list"
  fi
  if [[ "$kind" == "appimage" ]]; then
    backup_file "$LOCAL_BIN/egregore-lens" "bin/egregore-lens" "$backup_dir" "$backed_up_list"
    backup_file "$APPIMAGE_DEST" "appimage/Egregore_Lens.AppImage" "$backup_dir" "$backed_up_list"
    if [[ -n "$icon_src" && -f "$icon_src" ]]; then
      backup_file "$USER_ICONS/egregore-lens.png" "icons/egregore-lens.png" "$backup_dir" "$backed_up_list"
    fi
  fi

  write_manifest "$manifest_path" "$kind" "$data_home_abs" "$user_data_abs" "$service_unit" "$installed_exec" "0" "1" "1" "0" "$had_prior_tray_autostart" "$had_prior_tray_bin"

  # Write user-owned launcher.env pointing directly at --data-home (zero copying).
  mkdir -p "$LAUNCHER_ENV_DIR"
  local env_tmp="$LAUNCHER_ENV_DIR/.launcher.env.tmp.$$"
  {
    printf '# Managed by switch-desktop-install.sh — points packaged Lens at existing data in place.\n'
    printf 'LENS_DATA_HOME=%s\n' "$data_home_abs"
    if [[ -n "$user_data_abs" ]]; then
      printf 'LENS_ELECTRON_USER_DATA_DIR=%s\n' "$user_data_abs"
    fi
    printf 'LENS_MOBILE_ENABLED=1\n'
  } > "$env_tmp"
  chmod 0600 "$env_tmp"
  mv -f "$env_tmp" "$LAUNCHER_ENV_FILE"

  local installed_icon=0
  if [[ "$kind" == "appimage" && -n "$icon_src" && -f "$icon_src" ]]; then
    installed_icon=1
  fi
  write_manifest "$manifest_path" "$kind" "$data_home_abs" "$user_data_abs" "$service_unit" "$installed_exec" "$installed_icon" "1" "1" "1" "$had_prior_tray_autostart" "$had_prior_tray_bin"

  if [[ "$kind" == "deb" ]]; then
    if [[ "$(id -u)" -eq 0 ]]; then
      apt-get install -y "$pkg_abs" || {
        echo "switch-desktop-install: package install failed; recover with: $0 rollback --backup \"$backup_dir\"" >&2
        exit 1
      }
    else
      sudo apt-get install -y "$pkg_abs" || {
        echo "switch-desktop-install: package install failed; recover with: $0 rollback --backup \"$backup_dir\"" >&2
        exit 1
      }
    fi
  else
    mkdir -p "$APPIMAGE_INSTALL_DIR" "$USER_APPS" "$LOCAL_BIN"
    install -m 0755 "$pkg_abs" "$APPIMAGE_DEST" || {
      echo "switch-desktop-install: AppImage copy failed; recover with: $0 rollback --backup \"$backup_dir\"" >&2
      exit 1
    }
    ln -sfn "$APPIMAGE_DEST" "$LOCAL_BIN/egregore-lens"
    if [[ "$installed_icon" -eq 1 ]]; then
      mkdir -p "$USER_ICONS"
      install -m 0644 "$icon_src" "$USER_ICONS/egregore-lens.png"
    fi
    cat > "$USER_APPS/egregore-lens.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Egregore Lens
Comment=Work with Claude, Codex, Antigravity and OpenCode in one app.
Exec=$APPIMAGE_DEST %U
TryExec=$APPIMAGE_DEST
Icon=egregore-lens
Categories=Development;Utility;
Terminal=false
StartupNotify=true
StartupWMClass=egregore-lens-electron-prealpha
EOF
  fi

  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q "$USER_APPS" >/dev/null 2>&1 || true
  fi

  if [[ "$no_launch" -eq 0 ]]; then
    nohup "$installed_exec" >/dev/null 2>&1 &
  fi

  echo "Installed Egregore Lens ($kind) using data folder in place: $data_home_abs"
  echo "Backup recorded at: $backup_dir"
  echo "To roll back with zero data loss:"
  echo "  $0 rollback --backup \"$backup_dir\""
}

cmd_rollback() {
  local backup_dir="" no_launch=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --backup) backup_dir="${2:-}"; shift 2 ;;
      --no-launch) no_launch=1; shift ;;
      -h|--help) usage; exit 0 ;;
      *) die "unknown argument: $1" ;;
    esac
  done

  [[ -n "$backup_dir" ]] || die "--backup is required"
  local manifest="$backup_dir/manifest.env"
  [[ -f "$manifest" ]] || die "backup manifest not found: $manifest"
  local rolled_back_marker="$backup_dir/ROLLED_BACK"
  if [[ -e "$rolled_back_marker" ]]; then
    die "backup has already been rolled back (refusing to repeat rollback): $backup_dir"
  fi

  # Refuse rollback if the backup inventory file itself is missing, BEFORE touching any live file.
  local backed_up_list="$backup_dir/backed-up.tsv"
  [[ -f "$backed_up_list" ]] || die "backup inventory missing: $backed_up_list"

  # Verify every recorded backup payload is still intact BEFORE mutating any live file.
  while IFS=$'\t' read -r rel orig_path; do
    [[ -n "$rel" && -n "$orig_path" ]] || continue
    local src="$backup_dir/files/$rel"
    if [[ ! -e "$src" && ! -L "$src" ]]; then
      die "backup payload missing (consumed or corrupted): $src"
    fi
  done < "$backed_up_list"

  local kind="" service_unit="" installed_icon=0 backup_complete=0 env_written=0 package_installed=0
  local had_prior_tray_autostart=0 had_prior_tray_bin=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      PACKAGE_KIND=*) kind="${line#PACKAGE_KIND=}" ;;
      SERVICE_UNIT=*) service_unit="${line#SERVICE_UNIT=}" ;;
      INSTALLED_ICON=*) installed_icon="${line#INSTALLED_ICON=}" ;;
      BACKUP_COMPLETE=*) backup_complete="${line#BACKUP_COMPLETE=}" ;;
      ENV_WRITTEN=*) env_written="${line#ENV_WRITTEN=}" ;;
      PACKAGE_INSTALLED=*) package_installed="${line#PACKAGE_INSTALLED=}" ;;
      HAD_PRIOR_TRAY_AUTOSTART=*) had_prior_tray_autostart="${line#HAD_PRIOR_TRAY_AUTOSTART=}" ;;
      HAD_PRIOR_TRAY_BIN=*) had_prior_tray_bin="${line#HAD_PRIOR_TRAY_BIN=}" ;;
    esac
  done < "$manifest"

  # Query dpkg state BEFORE mutating any live files so a query failure leaves
  # the system untouched.
  local cur_deb_state=""
  if [[ "$backup_complete" == "1" && "$package_installed" == "1" && "$kind" == "deb" ]]; then
    cur_deb_state="$(deb_package_state)"
  fi

  # Only remove newly written install artifacts if install actually progressed past backup.
  if [[ "$backup_complete" == "1" ]]; then
    if [[ "$env_written" == "1" ]]; then
      rm -f "$LAUNCHER_ENV_FILE"
    fi

    if [[ "$package_installed" == "1" ]]; then
      if [[ "$had_prior_tray_autostart" == "0" && -f "$TRAY_AUTOSTART_FILE" && ! -L "$TRAY_AUTOSTART_FILE" ]] && grep -q '^X-Egregore-Lens-Managed=true$' "$TRAY_AUTOSTART_FILE" 2>/dev/null; then
        rm -f "$TRAY_AUTOSTART_FILE"
      fi

      if [[ "$kind" == "deb" ]]; then
        if [[ "$cur_deb_state" == "present" ]]; then
          if [[ "$(id -u)" -eq 0 ]]; then
            apt-get remove -y egregore-lens
          else
            sudo apt-get remove -y egregore-lens
          fi
        fi
      elif [[ "$kind" == "appimage" ]]; then
        rm -f "$APPIMAGE_DEST" "$USER_APPS/egregore-lens.desktop" "$LOCAL_BIN/egregore-lens"
        if [[ "$had_prior_tray_bin" == "0" ]]; then
          rm -f "$APPIMAGE_TRAY_BIN"
        fi
        if [[ "$installed_icon" == "1" ]]; then
          rm -f "$USER_ICONS/egregore-lens.png"
        fi
      fi
    fi
  fi

  # Restore every backed-up user file verbatim.
  while IFS=$'\t' read -r rel orig_path; do
    [[ -n "$rel" && -n "$orig_path" ]] || continue
    local src="$backup_dir/files/$rel"
    if [[ -e "$src" || -L "$src" ]]; then
      mkdir -p "$(dirname "$orig_path")"
      mv -f -- "$src" "$orig_path"
    fi
  done < "$backed_up_list"

  date -u +"%Y-%m-%dT%H:%M:%SZ" > "$rolled_back_marker"

  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q "$USER_APPS" >/dev/null 2>&1 || true
  fi

  if [[ "$no_launch" -eq 0 && -n "$service_unit" ]] && command -v systemctl >/dev/null 2>&1; then
    systemctl --user start "$service_unit" || true
  fi

  echo "Rolled back Egregore Lens ($kind) from backup: $backup_dir"
}

case "${1:-}" in
  install) shift; cmd_install "$@" ;;
  rollback) shift; cmd_rollback "$@" ;;
  -h|--help|"") usage; exit 0 ;;
  *) die "unknown subcommand: $1" ;;
esac
