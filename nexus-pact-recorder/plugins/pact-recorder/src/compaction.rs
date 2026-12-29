// SPDX-License-Identifier: MIT
//! Signal-driven cooperative compaction worker and OS resource guards for `hook-runner`.

use crate::storage::AgentHookRecorder;
use pactree::PactAppendFailure;
use serde_json::{Value, json};
use std::fs;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Instant;

pub const DEFAULT_DISK_HEADROOM_BYTES: u64 = 64 * 1024 * 1024;
pub const DEFAULT_MIN_AVAILABLE_MEM_BYTES: u64 = 512 * 1024 * 1024;

const CANDIDATE_INFIX: &str = ".repack-";
const CANDIDATE_SUFFIX: &str = ".tmp";

#[derive(Clone, Debug)]
pub struct CompactionGuardConfig {
    pub disk_headroom_bytes: u64,
    pub min_available_mem_bytes: Option<u64>,
    pub low_priority: bool,
    pub max_queued_bytes: usize,
}

impl Default for CompactionGuardConfig {
    fn default() -> Self {
        Self {
            disk_headroom_bytes: DEFAULT_DISK_HEADROOM_BYTES,
            min_available_mem_bytes: Some(DEFAULT_MIN_AVAILABLE_MEM_BYTES),
            low_priority: true,
            max_queued_bytes: 16 * 1024 * 1024,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CompactionOutcome {
    Completed {
        bytes_before: u64,
        bytes_after: u64,
        repacked: bool,
    },
    Skipped {
        bytes_before: u64,
        reason: &'static str,
    },
    Cancelled {
        bytes_before: u64,
    },
    Failed {
        bytes_before: u64,
        error_category: String,
    },
    Panicked {
        bytes_before: u64,
    },
}

pub struct CompactionResult {
    pub request_id: String,
    pub generation: String,
    pub agent_id: String,
    pub key: String,
    pub outcome: CompactionOutcome,
    pub duration_ms: u64,
    pub cpu_ms: u64,
    pub recorder: Option<AgentHookRecorder>,
}

pub enum CompactionTarget {
    /// Already-open lane moved off the coordinator thread (already holds ownership lock).
    Open(Box<AgentHookRecorder>),
    /// Cold lane opened on the compaction thread so pre-ACK never blocks on locks or disk scans.
    Cold {
        root: PathBuf,
        gateway: String,
        agent_id: String,
        generation: String,
    },
}

pub struct CompactionJob {
    pub request_id: String,
    pub generation: String,
    pub agent_id: String,
    pub key: String,
    pub pact_path: PathBuf,
    pub target: CompactionTarget,
    pub cancel: Arc<AtomicBool>,
    pub guard: CompactionGuardConfig,
}

/// Remove stale `<file>.repack-*.tmp` files. Callers MUST already hold the recording's
/// ownership lock before calling this function.
pub fn remove_stale_repack_temps(pact_path: &Path) -> u64 {
    let Some(parent) = pact_path.parent() else {
        return 0;
    };
    let Some(base) = pact_path.file_name().and_then(|n| n.to_str()) else {
        return 0;
    };
    let prefix = format!("{base}{CANDIDATE_INFIX}");
    let Ok(entries) = fs::read_dir(parent) else {
        return 0;
    };
    let mut removed = 0_u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(&prefix)
            && name_str.ends_with(CANDIDATE_SUFFIX)
            && fs::remove_file(entry.path()).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

pub fn required_free_bytes(file_bytes: u64, config: &CompactionGuardConfig) -> u64 {
    let headroom = config.disk_headroom_bytes.max(file_bytes / 10);
    file_bytes.saturating_add(headroom)
}

pub fn has_disk_space_for_repack(
    pact_path: &Path,
    file_bytes: u64,
    config: &CompactionGuardConfig,
) -> bool {
    let Some(parent) = pact_path.parent() else {
        return false;
    };
    let Some(avail) = available_disk_bytes(parent) else {
        return false;
    };
    avail >= required_free_bytes(file_bytes, config)
}

pub fn has_memory_headroom(config: &CompactionGuardConfig) -> bool {
    let Some(min_bytes) = config.min_available_mem_bytes else {
        return true;
    };
    match available_memory_bytes() {
        Some(avail) => avail >= min_bytes,
        None => true,
    }
}

#[cfg(unix)]
pub fn available_disk_bytes(dir: &Path) -> Option<u64> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c_path = CString::new(dir.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    #[allow(clippy::unnecessary_cast)]
    let bavail = stat.f_bavail as u64;
    #[allow(clippy::unnecessary_cast)]
    let frsize = stat.f_frsize as u64;
    Some(bavail.saturating_mul(frsize))
}

#[cfg(windows)]
pub fn available_disk_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut wide: Vec<u16> = dir.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut free_avail: u64 = 0;
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_avail,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok != 0 { Some(free_avail) } else { None }
}

#[cfg(target_os = "linux")]
pub fn available_memory_bytes() -> Option<u64> {
    let text = fs::read_to_string("/proc/meminfo").ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemAvailable:") {
            let kb = rest.split_whitespace().next()?.parse::<u64>().ok()?;
            return Some(kb.saturating_mul(1024));
        }
    }
    None
}

#[cfg(not(target_os = "linux"))]
pub fn available_memory_bytes() -> Option<u64> {
    None
}

#[cfg(target_os = "linux")]
pub fn lower_current_thread_priority() {
    unsafe {
        let _ = libc::syscall(
            libc::SYS_setpriority,
            libc::PRIO_PROCESS as libc::c_long,
            0_i64,
            19_i64,
        );
        let ioprio = (3_i64) << 13;
        let _ = libc::syscall(libc::SYS_ioprio_set, 1_i64, 0_i64, ioprio);
    }
}

#[cfg(windows)]
pub fn lower_current_thread_priority() {
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_IDLE,
    };
    unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_IDLE);
    }
}

#[cfg(all(not(target_os = "linux"), not(windows)))]
pub fn lower_current_thread_priority() {}

#[cfg(target_os = "linux")]
pub fn thread_cpu_time_ms() -> u64 {
    let mut ts: libc::timespec = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut ts) };
    if rc != 0 {
        return 0;
    }
    let secs = (ts.tv_sec.max(0) as u64).saturating_mul(1_000);
    let nanos = (ts.tv_nsec.max(0) as u64) / 1_000_000;
    secs.saturating_add(nanos)
}

#[cfg(not(target_os = "linux"))]
pub fn thread_cpu_time_ms() -> u64 {
    0
}

pub fn format_finished_event(
    protocol: &str,
    result: &CompactionResult,
    cancel_wait_ms: Option<u64>,
) -> Value {
    let (status, bytes_before, bytes_after, aborted, error_category, reason) = match &result.outcome
    {
        CompactionOutcome::Completed {
            bytes_before,
            bytes_after,
            repacked,
        } => (
            if *repacked { "repacked" } else { "noop" },
            *bytes_before,
            *bytes_after,
            false,
            Value::Null,
            Value::Null,
        ),
        CompactionOutcome::Skipped {
            bytes_before,
            reason,
        } => (
            "nothing_to_do",
            *bytes_before,
            *bytes_before,
            false,
            Value::Null,
            Value::String((*reason).to_string()),
        ),
        CompactionOutcome::Cancelled { bytes_before } => (
            "cancelled",
            *bytes_before,
            *bytes_before,
            true,
            Value::Null,
            Value::Null,
        ),
        CompactionOutcome::Failed {
            bytes_before,
            error_category,
        } => (
            "failed",
            *bytes_before,
            *bytes_before,
            true,
            Value::String(error_category.clone()),
            Value::Null,
        ),
        CompactionOutcome::Panicked { bytes_before } => (
            "panicked",
            *bytes_before,
            *bytes_before,
            true,
            Value::String("panic".to_string()),
            Value::Null,
        ),
    };
    let mut payload = json!({
        "status": status,
        "aborted": aborted,
        "bytesBefore": bytes_before,
        "bytesAfter": bytes_after,
        "durationMs": result.duration_ms,
        "cpuMs": result.cpu_ms,
        "cancelWaitMs": cancel_wait_ms,
        "error": error_category,
    });
    if !reason.is_null() {
        payload["reason"] = reason;
    }
    json!({
        "protocol": protocol,
        "event": "compact.finished",
        "requestId": result.request_id,
        "generation": result.generation,
        "agentId": result.agent_id,
        "recordingId": result.key,
        "result": payload,
    })
}

/// Ensures the coordinator always receives a completion event even if a worker thread unwinds.
pub struct CompletionGuard<F: FnOnce(CompactionResult)> {
    request_id: String,
    generation: String,
    agent_id: String,
    key: String,
    bytes_before: u64,
    started_at: Instant,
    cpu_start_ms: u64,
    sender: Option<F>,
}

impl<F: FnOnce(CompactionResult)> CompletionGuard<F> {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        request_id: String,
        generation: String,
        agent_id: String,
        key: String,
        bytes_before: u64,
        started_at: Instant,
        cpu_start_ms: u64,
        sender: F,
    ) -> Self {
        Self {
            request_id,
            generation,
            agent_id,
            key,
            bytes_before,
            started_at,
            cpu_start_ms,
            sender: Some(sender),
        }
    }

    pub fn complete(mut self, result: CompactionResult) {
        if let Some(send) = self.sender.take() {
            send(result);
        }
    }
}

impl<F: FnOnce(CompactionResult)> Drop for CompletionGuard<F> {
    fn drop(&mut self) {
        if let Some(send) = self.sender.take() {
            send(CompactionResult {
                request_id: self.request_id.clone(),
                generation: self.generation.clone(),
                agent_id: self.agent_id.clone(),
                key: self.key.clone(),
                outcome: CompactionOutcome::Panicked {
                    bytes_before: self.bytes_before,
                },
                duration_ms: self.started_at.elapsed().as_millis() as u64,
                cpu_ms: thread_cpu_time_ms().saturating_sub(self.cpu_start_ms),
                recorder: None,
            });
        }
    }
}

/// Spawn the compaction side thread. Returns `Err(io::Error)` instead of panicking so the
/// coordinator can restore the lane and continue recording.
pub fn run_compaction_job(
    job: CompactionJob,
    on_done: impl FnOnce(CompactionResult) + Send + 'static,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    let CompactionJob {
        request_id,
        generation,
        agent_id,
        key,
        pact_path,
        target,
        cancel,
        guard: cfg,
    } = job;
    std::thread::Builder::new()
        .name("pact-compactor".to_string())
        .spawn(move || {
            if cfg.low_priority {
                lower_current_thread_priority();
            }
            let bytes_before = fs::metadata(&pact_path).map(|m| m.len()).unwrap_or(0);
            let started_at = Instant::now();
            let cpu_start_ms = thread_cpu_time_ms();
            let guard = CompletionGuard::new(
                request_id.clone(),
                generation.clone(),
                agent_id.clone(),
                key.clone(),
                bytes_before,
                started_at,
                cpu_start_ms,
                on_done,
            );
            let body = catch_unwind(AssertUnwindSafe(move || {
                // Acquire ownership lock BEFORE any stale temp cleanup or disk checks.
                let mut recorder = match target {
                    CompactionTarget::Open(rec) => *rec,
                    CompactionTarget::Cold {
                        root,
                        gateway,
                        agent_id: cold_agent,
                        generation: cold_gen,
                    } => {
                        if !pact_path.exists() {
                            let duration_ms = started_at.elapsed().as_millis() as u64;
                            let cpu_ms = thread_cpu_time_ms().saturating_sub(cpu_start_ms);
                            return CompactionResult {
                                request_id,
                                generation,
                                agent_id,
                                key,
                                outcome: CompactionOutcome::Skipped {
                                    bytes_before: 0,
                                    reason: "recording_missing",
                                },
                                duration_ms,
                                cpu_ms,
                                recorder: None,
                            };
                        }
                        match AgentHookRecorder::open_or_create(
                            &root,
                            &gateway,
                            &cold_agent,
                            &cold_gen,
                        ) {
                            Ok(rec) => rec,
                            Err(err) => {
                                let duration_ms = started_at.elapsed().as_millis() as u64;
                                let cpu_ms = thread_cpu_time_ms().saturating_sub(cpu_start_ms);
                                return CompactionResult {
                                    request_id,
                                    generation,
                                    agent_id,
                                    key,
                                    outcome: CompactionOutcome::Failed {
                                        bytes_before,
                                        error_category: err.code,
                                    },
                                    duration_ms,
                                    cpu_ms,
                                    recorder: None,
                                };
                            }
                        }
                    }
                };

                let locked_path = recorder.pact_path().to_path_buf();
                // Now that we hold OwnershipLock + WriterLock, stale .repack-*.tmp files belong
                // solely to crashed prior runs and are safe to remove.
                let _ = remove_stale_repack_temps(&locked_path);
                let current_bytes = fs::metadata(&locked_path)
                    .map(|m| m.len())
                    .unwrap_or(bytes_before);
                if current_bytes == 0 {
                    let duration_ms = started_at.elapsed().as_millis() as u64;
                    let cpu_ms = thread_cpu_time_ms().saturating_sub(cpu_start_ms);
                    return CompactionResult {
                        request_id,
                        generation,
                        agent_id,
                        key,
                        outcome: CompactionOutcome::Skipped {
                            bytes_before: 0,
                            reason: "empty",
                        },
                        duration_ms,
                        cpu_ms,
                        recorder: Some(recorder),
                    };
                }
                if !has_disk_space_for_repack(&locked_path, current_bytes, &cfg) {
                    let duration_ms = started_at.elapsed().as_millis() as u64;
                    let cpu_ms = thread_cpu_time_ms().saturating_sub(cpu_start_ms);
                    return CompactionResult {
                        request_id,
                        generation,
                        agent_id,
                        key,
                        outcome: CompactionOutcome::Skipped {
                            bytes_before: current_bytes,
                            reason: "low_disk_space",
                        },
                        duration_ms,
                        cpu_ms,
                        recorder: Some(recorder),
                    };
                }

                let res = recorder.maintain_cancelable(&cancel);
                let duration_ms = started_at.elapsed().as_millis() as u64;
                let cpu_ms = thread_cpu_time_ms().saturating_sub(cpu_start_ms);
                match res {
                    Ok(report) => CompactionResult {
                        request_id,
                        generation,
                        agent_id,
                        key,
                        outcome: CompactionOutcome::Completed {
                            bytes_before: report.file_bytes_before,
                            bytes_after: report.file_bytes_after,
                            repacked: report.repacked,
                        },
                        duration_ms,
                        cpu_ms,
                        recorder: Some(recorder),
                    },
                    Err(PactAppendFailure::Cancelled) => CompactionResult {
                        request_id,
                        generation,
                        agent_id,
                        key,
                        outcome: CompactionOutcome::Cancelled {
                            bytes_before: current_bytes,
                        },
                        duration_ms,
                        cpu_ms,
                        recorder: Some(recorder),
                    },
                    Err(err) => CompactionResult {
                        request_id,
                        generation,
                        agent_id,
                        key,
                        outcome: CompactionOutcome::Failed {
                            bytes_before: current_bytes,
                            error_category: err.category().to_string(),
                        },
                        duration_ms,
                        cpu_ms,
                        recorder: None,
                    },
                }
            }));
            if let Ok(result) = body {
                guard.complete(result);
            }
        })
}
