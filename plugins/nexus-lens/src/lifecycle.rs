//! Crash-leftover detection and safe process termination before opening `lens.db`
//! and binding the bridge socket. Never terminates a process by PID alone: verifies
//! PID + `/proc/<pid>/stat` start time + executable path + Nexus home.

use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::time::{Duration, Instant};

const PID_FILE: &str = "bridge.pid.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PidRecord {
    pid: u32,
    start_time_ticks: u64,
    exe: String,
    nexus_home: String,
    socket_path: String,
}

/// Holds ownership of `bridge.pid.json` and cleans up on graceful drop.
pub struct BridgeLock {
    pid_path: PathBuf,
    #[cfg_attr(not(unix), allow(dead_code))]
    socket_path: PathBuf,
    endpoint_path: PathBuf,
    owned_pid: u32,
}

impl BridgeLock {
    /// Reclaim any crashed/leftover bridge worker for the same `(exe, nexus_home, start_time_ticks)`,
    /// remove any stale socket file, and record our own process metadata.
    pub fn acquire(home: &Path, socket_path: &Path, endpoint_path: &Path) -> Result<Self> {
        let dir = home.join("lens-bridge");
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(&dir)
            .map_err(|_| Error::Unavailable("cannot create lens-bridge directory".into()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
        }

        let canonical_home = canonical_string(home);
        let current_exe = current_exe_string()?;
        let pid_path = dir.join(PID_FILE);
        let my_pid = std::process::id();

        if let Ok(raw) = fs::read_to_string(&pid_path)
            && let Ok(rec) = serde_json::from_str::<PidRecord>(&raw)
            && rec.pid != my_pid
            && rec.nexus_home == canonical_home
            && exe_is_same_program(&rec.exe, &current_exe)
        {
            terminate_verified_leftover(rec.pid, rec.start_time_ticks, &rec.exe);
        }

        // Safe to remove stale socket file now that no verified owner is running.
        #[cfg(unix)]
        if socket_path.exists() {
            let _ = fs::remove_file(socket_path);
        }

        let start_time_ticks = proc_start_time_ticks(my_pid).unwrap_or(0);
        let record = PidRecord {
            pid: my_pid,
            start_time_ticks,
            exe: current_exe,
            nexus_home: canonical_home,
            socket_path: socket_path.to_string_lossy().into_owned(),
        };
        let encoded = serde_json::to_vec(&record)
            .map_err(|_| Error::Unavailable("cannot encode bridge pid record".into()))?;
        write_private_file(&pid_path, &encoded)?;

        Ok(Self {
            pid_path,
            socket_path: socket_path.to_path_buf(),
            endpoint_path: endpoint_path.to_path_buf(),
            owned_pid: my_pid,
        })
    }
}

impl Drop for BridgeLock {
    fn drop(&mut self) {
        if let Ok(raw) = fs::read_to_string(&self.pid_path)
            && let Ok(rec) = serde_json::from_str::<PidRecord>(&raw)
            && rec.pid == self.owned_pid
        {
            let _ = fs::remove_file(&self.pid_path);
            #[cfg(unix)]
            let _ = fs::remove_file(&self.socket_path);
            let _ = fs::remove_file(&self.endpoint_path);
        }
    }
}

pub fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|_| Error::Unavailable("cannot write bridge metadata".into()))?;
        f.write_all(bytes)
            .map_err(|_| Error::Unavailable("cannot write bridge metadata".into()))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(&tmp, bytes)
            .map_err(|_| Error::Unavailable("cannot write bridge metadata".into()))?;
    }
    #[cfg(windows)]
    {
        replace_file_atomic_windows(&tmp, path)?;
    }
    #[cfg(not(windows))]
    {
        fs::rename(&tmp, path)
            .map_err(|_| Error::Unavailable("cannot commit bridge metadata".into()))?;
    }
    Ok(())
}

#[cfg(windows)]
fn replace_file_atomic_windows(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x0000_0001;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x0000_0008;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let from_w: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to_w: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `from_w` and `to_w` are NUL-terminated UTF-16 paths valid for the call duration.
    let ok = unsafe {
        MoveFileExW(
            from_w.as_ptr(),
            to_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        let _ = fs::remove_file(from);
        return Err(Error::Unavailable("cannot commit bridge metadata".into()));
    }
    Ok(())
}

fn canonical_string(path: &Path) -> String {
    fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned()
}

fn current_exe_string() -> Result<String> {
    let exe = std::env::current_exe()
        .map_err(|_| Error::Unavailable("cannot determine bridge executable path".into()))?;
    Ok(normalize_exe_path(&exe))
}

fn normalize_exe_path(path: &Path) -> String {
    let raw = fs::canonicalize(path)
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .into_owned();
    raw.strip_suffix(" (deleted)").unwrap_or(&raw).to_string()
}

fn exe_is_same_program(recorded_exe: &str, current_exe: &str) -> bool {
    if recorded_exe == current_exe {
        return true;
    }
    let rec_name = Path::new(recorded_exe).file_name().and_then(|s| s.to_str());
    let cur_name = Path::new(current_exe).file_name().and_then(|s| s.to_str());
    matches!((rec_name, cur_name), (Some("nexus-lens"), Some("nexus-lens")))
}

/// Extract field 22 (`starttime`) from `/proc/<pid>/stat` on Linux.
/// Parses after the last `')'` so process names containing spaces or parentheses are safe.
pub fn proc_start_time_ticks(pid: u32) -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        let after_comm = stat.rsplit_once(')')?.1;
        // Fields after comm start at field 3 (state); field 22 is index 19 (0-based).
        after_comm.split_whitespace().nth(19)?.parse::<u64>().ok()
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

#[cfg(unix)]
fn proc_exe_matches(pid: u32, expected_exe: &str) -> bool {
    #[cfg(target_os = "linux")]
    {
        match fs::read_link(format!("/proc/{pid}/exe")) {
            Ok(p) => normalize_exe_path(&p) == expected_exe,
            Err(_) => false,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (pid, expected_exe);
        false
    }
}

#[cfg(unix)]
fn is_verified_same_process(pid: u32, expected_start_ticks: u64, expected_exe: &str) -> bool {
    if expected_start_ticks == 0 {
        return false;
    }
    proc_start_time_ticks(pid) == Some(expected_start_ticks) && proc_exe_matches(pid, expected_exe)
}

#[cfg(unix)]
unsafe extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

#[cfg(unix)]
fn send_signal(pid: u32, sig: i32) {
    if let Ok(p) = i32::try_from(pid)
        && p > 1
    {
        // SAFETY: `kill(pid, sig)` is called only after verifying `/proc/<pid>/stat` start time
        // and `/proc/<pid>/exe` match our own executable and Nexus home.
        unsafe {
            let _ = kill(p, sig);
        }
    }
}

fn terminate_verified_leftover(pid: u32, expected_start_ticks: u64, expected_exe: &str) {
    #[cfg(not(unix))]
    let _ = (pid, expected_start_ticks, expected_exe);
    #[cfg(unix)]
    {
        if !is_verified_same_process(pid, expected_start_ticks, expected_exe) {
            return;
        }
        const SIGTERM: i32 = 15;
        const SIGKILL: i32 = 9;
        send_signal(pid, SIGTERM);
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if !is_verified_same_process(pid, expected_start_ticks, expected_exe) {
                return;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        if is_verified_same_process(pid, expected_start_ticks, expected_exe) {
            send_signal(pid, SIGKILL);
            let kill_deadline = Instant::now() + Duration::from_secs(1);
            while Instant::now() < kill_deadline {
                if !is_verified_same_process(pid, expected_start_ticks, expected_exe) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(target_os = "linux")]
    use super::*;

    #[test]
    fn current_process_start_time_is_readable_on_linux() {
        #[cfg(target_os = "linux")]
        {
            let pid = std::process::id();
            let ticks = proc_start_time_ticks(pid).expect("readable /proc/self/stat");
            assert!(ticks > 0);
            let exe = current_exe_string().unwrap();
            assert!(is_verified_same_process(pid, ticks, &exe));
            assert!(!is_verified_same_process(pid, ticks + 1, &exe));
            assert!(!is_verified_same_process(pid, ticks, "/bin/not-us"));
        }
    }
}
