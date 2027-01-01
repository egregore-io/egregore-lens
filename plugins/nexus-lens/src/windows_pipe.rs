//! Windows named-pipe transport for the local Lens bridge (`\\.\pipe\nexus-lens-bridge-<hash>`).
//!
//! Uses minimal `kernel32`/`advapi32` FFI with zero external crate dependencies:
//! - First pipe instance is created with `FILE_FLAG_FIRST_PIPE_INSTANCE` to prevent squatting.
//! - Owner-only DACL (`D:P(A;;GA;;;OW)`) plus `PIPE_REJECT_REMOTE_CLIENTS` restricts access to
//!   the local owner account on this machine.
//! - Uses `FILE_FLAG_OVERLAPPED` with per-operation `OVERLAPPED` events so concurrent reader
//!   and writer threads never deadlock on the kernel file-object lock.
//! - Wraps the Win32 `HANDLE` in `Arc<PipeHandle>` and cancels in-flight I/O via `CancelIoEx`,
//!   eliminating any raw-handle drop race.
//! - Reuses `negotiate_hello` / `run_client_session` from `socket_server` for identical protocol
//!   semantics across Unix domain sockets and Windows named pipes.

use sha2::{Digest, Sha256};
use std::path::Path;
#[cfg(any(windows, test))]
use std::time::Duration;

#[cfg(any(windows, test))]
const ERROR_BROKEN_PIPE: u32 = 109;
#[cfg(any(windows, test))]
const ERROR_PIPE_BUSY: u32 = 231;
#[cfg(any(windows, test))]
const ERROR_NO_DATA: u32 = 232;
#[cfg(any(windows, test))]
const ERROR_OPERATION_ABORTED: u32 = 995;

#[cfg(any(windows, test))]
const CONNECT_RETRY_BUDGET: Duration = Duration::from_millis(2000);
#[cfg(any(windows, test))]
const MAX_ACCEPT_BACKOFF_MS: u64 = 250;

/// Classify the result of `CancelIoEx` + `GetOverlappedResult(..., b_wait = 1)` after a
/// `WAIT_TIMEOUT`. Bytes already completed before cancellation are preserved and returned
/// instead of being discarded as `TimedOut`.
#[cfg(any(windows, test))]
fn classify_timeout_completion(
    completed: bool,
    transferred: u32,
    last_error: u32,
    closed: bool,
    is_read: bool,
) -> std::io::Result<usize> {
    if completed {
        return Ok(transferred as usize);
    }
    if is_read
        && (last_error == ERROR_BROKEN_PIPE
            || last_error == ERROR_NO_DATA
            || (last_error == ERROR_OPERATION_ABORTED && closed))
    {
        return Ok(0);
    }
    if last_error == ERROR_OPERATION_ABORTED {
        let msg = if is_read {
            "named pipe read timed out"
        } else {
            "named pipe write timed out"
        };
        return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, msg));
    }
    Err(std::io::Error::from_raw_os_error(last_error as i32))
}

/// Return how many milliseconds to pass to `WaitNamedPipeW` on `ERROR_PIPE_BUSY`,
/// or `None` when the error is non-retryable or the retry budget has expired.
#[cfg(any(windows, test))]
fn connect_busy_wait_ms(last_error: u32, elapsed: Duration, budget: Duration) -> Option<u32> {
    if last_error != ERROR_PIPE_BUSY || elapsed >= budget {
        return None;
    }
    let remaining = budget.saturating_sub(elapsed).as_millis();
    Some(remaining.clamp(1, 250) as u32)
}

/// Bounded exponential backoff for transient accept-loop errors so the server never exits
/// permanently while its endpoint file remains on disk.
#[cfg(any(windows, test))]
fn next_accept_retry_backoff_ms(current_ms: u64) -> u64 {
    if current_ms == 0 {
        10
    } else {
        current_ms.saturating_mul(2).min(MAX_ACCEPT_BACKOFF_MS)
    }
}

/// Deterministic per-home Windows named-pipe path:
/// `\\.\pipe\nexus-lens-bridge-<16-hex-sha256-of-canonical-home>`.
pub fn windows_pipe_name(home: &Path) -> String {
    let canonical = std::fs::canonicalize(home)
        .unwrap_or_else(|_| home.to_path_buf())
        .to_string_lossy()
        .into_owned();
    let digest = Sha256::digest(canonical.as_bytes());
    let hex = format!("{digest:x}");
    format!(r"\\.\pipe\nexus-lens-bridge-{}", &hex[..16])
}

#[cfg(windows)]
mod imp {
    use super::{
        CONNECT_RETRY_BUDGET, ERROR_BROKEN_PIPE, ERROR_NO_DATA, ERROR_OPERATION_ABORTED,
        classify_timeout_completion, connect_busy_wait_ms, next_accept_retry_backoff_ms,
        windows_pipe_name,
    };
    use crate::lifecycle::{BridgeLock, write_private_file};
    use crate::socket_server::{
        BridgeService, PROTOCOL_VERSION, negotiate_hello, run_client_session,
    };
    use crate::{Error, Result};
    use serde_json::json;
    use std::ffi::c_void;
    use std::io::{Read, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::ptr;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    type Handle = *mut c_void;
    const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;

    const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
    const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
    const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
    const PIPE_TYPE_BYTE: u32 = 0x0000_0000;
    const PIPE_READMODE_BYTE: u32 = 0x0000_0000;
    const PIPE_WAIT: u32 = 0x0000_0000;
    const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
    const PIPE_UNLIMITED_INSTANCES: u32 = 255;

    const PIPE_BUFFER_BYTES: u32 = 64 * 1024;
    const SDDL_REVISION_1: u32 = 1;

    const ERROR_PIPE_CONNECTED: u32 = 535;
    const ERROR_IO_PENDING: u32 = 997;

    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    const INFINITE: u32 = 0xFFFF_FFFF;

    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;
    const OPEN_EXISTING: u32 = 3;

    #[repr(C)]
    struct SecurityAttributes {
        n_length: u32,
        lp_security_descriptor: *mut c_void,
        b_inherit_handle: i32,
    }

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offset: u32,
        offset_high: u32,
        h_event: Handle,
    }

    impl Overlapped {
        fn new(event: Handle) -> Self {
            Self {
                internal: 0,
                internal_high: 0,
                offset: 0,
                offset_high: 0,
                h_event: event,
            }
        }
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string_security_descriptor: *const u16,
            string_sd_revision: u32,
            security_descriptor: *mut *mut c_void,
            security_descriptor_size: *mut u32,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
        fn GetNamedPipeClientProcessId(pipe: Handle, pid: *mut u32) -> i32;
        fn CreateNamedPipeW(
            lp_name: *const u16,
            dw_open_mode: u32,
            dw_pipe_mode: u32,
            n_max_instances: u32,
            n_out_buffer_size: u32,
            n_in_buffer_size: u32,
            n_default_time_out: u32,
            lp_security_attributes: *mut SecurityAttributes,
        ) -> Handle;
        fn ConnectNamedPipe(h_named_pipe: Handle, lp_overlapped: *mut Overlapped) -> i32;
        fn DisconnectNamedPipe(h_named_pipe: Handle) -> i32;
        fn WaitNamedPipeW(lp_named_pipe_name: *const u16, n_time_out: u32) -> i32;
        fn CreateFileW(
            lp_file_name: *const u16,
            dw_desired_access: u32,
            dw_share_mode: u32,
            lp_security_attributes: *mut c_void,
            dw_creation_disposition: u32,
            dw_flags_and_attributes: u32,
            h_template_file: Handle,
        ) -> Handle;
        fn CreateEventW(
            lp_event_attributes: *mut c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> Handle;
        fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;
        fn GetOverlappedResult(
            h_file: Handle,
            lp_overlapped: *mut Overlapped,
            lp_number_of_bytes_transferred: *mut u32,
            b_wait: i32,
        ) -> i32;
        fn CancelIoEx(h_file: Handle, lp_overlapped: *mut Overlapped) -> i32;
        fn ReadFile(
            h_file: Handle,
            lp_buffer: *mut c_void,
            n_number_of_bytes_to_read: u32,
            lp_number_of_bytes_read: *mut u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        fn WriteFile(
            h_file: Handle,
            lp_buffer: *const c_void,
            n_number_of_bytes_to_write: u32,
            lp_number_of_bytes_written: *mut u32,
            lp_overlapped: *mut Overlapped,
        ) -> i32;
        fn CloseHandle(h_object: Handle) -> i32;
        fn GetLastError() -> u32;
    }

    fn to_wide_nul(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(Some(0))
            .collect()
    }

    struct OwnedEvent(Handle);
    impl OwnedEvent {
        fn new() -> std::io::Result<Self> {
            // SAFETY: creates an unnamed manual-reset Win32 event.
            let h = unsafe { CreateEventW(ptr::null_mut(), 1, 0, ptr::null()) };
            if h.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Self(h))
        }
    }
    impl Drop for OwnedEvent {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    struct OwnerOnlySd(*mut c_void);
    impl OwnerOnlySd {
        fn create() -> std::io::Result<Self> {
            // Protected DACL granting Generic All strictly to the Owner (OW).
            let sddl = to_wide_nul("D:P(A;;GA;;;OW)");
            let mut sd: *mut c_void = ptr::null_mut();
            // SAFETY: `sddl` is a valid NUL-terminated UTF-16 SDDL string.
            let ok = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut sd,
                    ptr::null_mut(),
                )
            };
            if ok == 0 || sd.is_null() {
                return Err(std::io::Error::last_os_error());
            }
            Ok(Self(sd))
        }
    }
    impl Drop for OwnerOnlySd {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = LocalFree(self.0);
                }
            }
        }
    }

    /// Ref-counted Win32 overlapped pipe handle shared safely across reader, writer,
    /// and shutdown closures without any raw-handle lifetime race.
    pub struct PipeHandle {
        handle: Handle,
        is_server: bool,
        closed: AtomicBool,
    }

    // SAFETY: Overlapped Win32 pipe HANDLEs support concurrent ReadFile/WriteFile/CancelIoEx.
    unsafe impl Send for PipeHandle {}
    unsafe impl Sync for PipeHandle {}

    impl PipeHandle {
        pub fn is_closed(&self) -> bool {
            self.closed.load(Ordering::Acquire)
        }

        pub fn cancel_all(&self) {
            // Set closed before CancelIoEx so a reader between ReadFile calls observes shutdown
            // instead of blocking indefinitely in WaitForSingleObject(INFINITE).
            self.closed.store(true, Ordering::Release);
            // SAFETY: `self.handle` stays open while any `Arc<PipeHandle>` exists.
            unsafe {
                let _ = CancelIoEx(self.handle, ptr::null_mut());
            }
        }
    }

    impl Drop for PipeHandle {
        fn drop(&mut self) {
            if self.is_server {
                unsafe {
                    let _ = DisconnectNamedPipe(self.handle);
                }
            }
            unsafe {
                let _ = CloseHandle(self.handle);
            }
        }
    }

    /// Overlapped Windows named-pipe stream supporting concurrent Read + Write
    /// and optional read timeout without deadlocking on the kernel file lock.
    #[derive(Clone)]
    pub struct PipeStream {
        inner: Arc<PipeHandle>,
        read_timeout_ms: u32,
    }

    impl PipeStream {
        pub fn set_read_timeout(&mut self, timeout: Option<Duration>) {
            self.read_timeout_ms = match timeout {
                Some(d) => d.as_millis().min(u32::MAX as u128 - 1) as u32,
                None => INFINITE,
            };
        }

        pub fn cancel(&self) {
            self.inner.cancel_all();
        }
    }

    impl Read for PipeStream {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.inner.is_closed() {
                return Ok(0);
            }
            let ev = OwnedEvent::new()?;
            let mut ov = Overlapped::new(ev.0);
            let to_read = buf.len().min(u32::MAX as usize) as u32;
            let mut read_bytes: u32 = 0;
            // SAFETY: `buf` and `ov` live until `GetOverlappedResult` completes or is cancelled.
            let ok = unsafe {
                ReadFile(
                    self.inner.handle,
                    buf.as_mut_ptr().cast(),
                    to_read,
                    &mut read_bytes,
                    &mut ov,
                )
            };
            if ok != 0 {
                return Ok(read_bytes as usize);
            }
            let err = unsafe { GetLastError() };
            if err == ERROR_BROKEN_PIPE || err == ERROR_NO_DATA || err == ERROR_OPERATION_ABORTED {
                return Ok(0);
            }
            if err != ERROR_IO_PENDING {
                return Err(std::io::Error::from_raw_os_error(err as i32));
            }
            // Re-check after ReadFile enters pending state to close the race with cancel_all().
            if self.inner.is_closed() {
                let (done, last_err) = unsafe {
                    let _ = CancelIoEx(self.inner.handle, &mut ov);
                    let done =
                        GetOverlappedResult(self.inner.handle, &mut ov, &mut read_bytes, 1) != 0;
                    let last_err = if done { 0 } else { GetLastError() };
                    (done, last_err)
                };
                return classify_timeout_completion(done, read_bytes, last_err, true, true);
            }
            let wait = unsafe { WaitForSingleObject(ev.0, self.read_timeout_ms) };
            if wait == WAIT_TIMEOUT {
                let (done, last_err) = unsafe {
                    let _ = CancelIoEx(self.inner.handle, &mut ov);
                    let done =
                        GetOverlappedResult(self.inner.handle, &mut ov, &mut read_bytes, 1) != 0;
                    let last_err = if done { 0 } else { GetLastError() };
                    (done, last_err)
                };
                return classify_timeout_completion(
                    done,
                    read_bytes,
                    last_err,
                    self.inner.is_closed(),
                    true,
                );
            }
            if wait != WAIT_OBJECT_0 {
                return Err(std::io::Error::last_os_error());
            }
            let done =
                unsafe { GetOverlappedResult(self.inner.handle, &mut ov, &mut read_bytes, 0) };
            if done == 0 {
                let code = unsafe { GetLastError() };
                if code == ERROR_BROKEN_PIPE
                    || code == ERROR_NO_DATA
                    || code == ERROR_OPERATION_ABORTED
                {
                    return Ok(0);
                }
                return Err(std::io::Error::from_raw_os_error(code as i32));
            }
            Ok(read_bytes as usize)
        }
    }

    impl Write for PipeStream {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if self.inner.is_closed() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "named pipe closed",
                ));
            }
            let ev = OwnedEvent::new()?;
            let mut ov = Overlapped::new(ev.0);
            let to_write = buf.len().min(u32::MAX as usize) as u32;
            let mut written: u32 = 0;
            // SAFETY: `buf` and `ov` live until `GetOverlappedResult` completes.
            let ok = unsafe {
                WriteFile(
                    self.inner.handle,
                    buf.as_ptr().cast(),
                    to_write,
                    &mut written,
                    &mut ov,
                )
            };
            if ok != 0 {
                return Ok(written as usize);
            }
            let err = unsafe { GetLastError() };
            if err != ERROR_IO_PENDING {
                return Err(std::io::Error::from_raw_os_error(err as i32));
            }
            let wait = unsafe { WaitForSingleObject(ev.0, 2000) };
            if wait == WAIT_TIMEOUT {
                let (done, last_err) = unsafe {
                    let _ = CancelIoEx(self.inner.handle, &mut ov);
                    let done =
                        GetOverlappedResult(self.inner.handle, &mut ov, &mut written, 1) != 0;
                    let last_err = if done { 0 } else { GetLastError() };
                    (done, last_err)
                };
                return classify_timeout_completion(
                    done,
                    written,
                    last_err,
                    self.inner.is_closed(),
                    false,
                );
            }
            let done = unsafe { GetOverlappedResult(self.inner.handle, &mut ov, &mut written, 0) };
            if done == 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(written as usize)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// Open an overlapped client connection to an existing local Windows named pipe,
    /// retrying `ERROR_PIPE_BUSY` with `WaitNamedPipeW` within a bounded deadline.
    pub fn connect_pipe(path: &str) -> std::io::Result<PipeStream> {
        let wide = to_wide_nul(path);
        let started = Instant::now();
        loop {
            // SAFETY: `wide` is a NUL-terminated UTF-16 pipe path valid for the duration of the call.
            let handle = unsafe {
                CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ | GENERIC_WRITE,
                    0,
                    ptr::null_mut(),
                    OPEN_EXISTING,
                    FILE_FLAG_OVERLAPPED,
                    ptr::null_mut(),
                )
            };
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                return Ok(PipeStream {
                    inner: Arc::new(PipeHandle {
                        handle,
                        is_server: false,
                        closed: AtomicBool::new(false),
                    }),
                    read_timeout_ms: INFINITE,
                });
            }
            let err = unsafe { GetLastError() };
            let Some(wait_ms) = connect_busy_wait_ms(err, started.elapsed(), CONNECT_RETRY_BUDGET)
            else {
                return Err(std::io::Error::from_raw_os_error(err as i32));
            };
            // SAFETY: `wide` is a NUL-terminated UTF-16 pipe path valid for the call duration.
            unsafe {
                let _ = WaitNamedPipeW(wide.as_ptr(), wait_ms);
            }
        }
    }

    fn create_pipe_instance(pipe_name: &str, first: bool) -> std::io::Result<Handle> {
        let wide = to_wide_nul(pipe_name);
        let sd = OwnerOnlySd::create()?;
        let mut sa = SecurityAttributes {
            n_length: std::mem::size_of::<SecurityAttributes>() as u32,
            lp_security_descriptor: sd.0,
            b_inherit_handle: 0,
        };
        let open_mode = if first {
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED
        };
        let pipe_mode =
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
        // SAFETY: `wide` and `sa` (with `sd`) live for the duration of `CreateNamedPipeW`.
        let handle = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                open_mode,
                pipe_mode,
                PIPE_UNLIMITED_INSTANCES,
                PIPE_BUFFER_BYTES,
                PIPE_BUFFER_BYTES,
                0,
                &mut sa,
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        Ok(handle)
    }

    pub struct SocketServer {
        pub pipe_name: String,
        pub endpoint_path: PathBuf,
        stop: Arc<AtomicBool>,
        handle: Option<std::thread::JoinHandle<()>>,
        _lock: BridgeLock,
    }

    impl SocketServer {
        pub fn start(home: &Path, service: Arc<BridgeService>) -> Result<Self> {
            let dir = home.join("lens-bridge");
            let pipe_name = windows_pipe_name(home);
            let endpoint_path = dir.join("lens-bridge-endpoint.json");
            let lock = BridgeLock::acquire(home, Path::new(&pipe_name), &endpoint_path)?;
            Self::start_with_lock(home, service, lock)
        }

        pub fn start_with_lock(
            home: &Path,
            service: Arc<BridgeService>,
            lock: BridgeLock,
        ) -> Result<Self> {
            let dir = home.join("lens-bridge");
            let pipe_name = windows_pipe_name(home);
            let endpoint_path = dir.join("lens-bridge-endpoint.json");

            let first_handle = create_pipe_instance(&pipe_name, true)
                .map_err(|_| Error::Unavailable("cannot create Windows named pipe".into()))?;
            let first_raw = first_handle as usize;

            let endpoint_json = serde_json::to_vec_pretty(&json!({
                "version": PROTOCOL_VERSION,
                "transport": "named_pipe",
                "path": pipe_name,
                "capabilities": service.capabilities(),
                "maxPieceBytes": service.max_piece_bytes,
                "pid": std::process::id(),
            }))
            .map_err(|_| Error::Unavailable("cannot encode bridge endpoint".into()))?;
            write_private_file(&endpoint_path, &endpoint_json)?;

            let stop = Arc::new(AtomicBool::new(false));
            let stop_flag = Arc::clone(&stop);
            let accept_pipe_name = pipe_name.clone();
            let handle = std::thread::Builder::new()
                .name("lens-bridge-accept".into())
                .spawn(move || {
                    let mut pending = Some(first_raw as Handle);
                    let mut retry_backoff_ms: u64 = 0;
                    while !stop_flag.load(Ordering::Relaxed) {
                        let h = match pending.take() {
                            Some(existing) => existing,
                            None => match create_pipe_instance(&accept_pipe_name, false) {
                                Ok(new_h) => new_h,
                                Err(_) => {
                                    retry_backoff_ms =
                                        next_accept_retry_backoff_ms(retry_backoff_ms);
                                    std::thread::sleep(Duration::from_millis(retry_backoff_ms));
                                    continue;
                                }
                            },
                        };
                        retry_backoff_ms = 0;
                        let Ok(ev) = OwnedEvent::new() else {
                            unsafe {
                                let _ = CloseHandle(h);
                            }
                            retry_backoff_ms = next_accept_retry_backoff_ms(retry_backoff_ms);
                            std::thread::sleep(Duration::from_millis(retry_backoff_ms));
                            continue;
                        };
                        let mut ov = Overlapped::new(ev.0);
                        let connected = unsafe { ConnectNamedPipe(h, &mut ov) };
                        let ready = if connected != 0 {
                            true
                        } else {
                            match unsafe { GetLastError() } {
                                ERROR_PIPE_CONNECTED => true,
                                ERROR_IO_PENDING => {
                                    let mut dummy: u32 = 0;
                                    loop {
                                        if stop_flag.load(Ordering::Relaxed) {
                                            unsafe {
                                                let _ = CancelIoEx(h, &mut ov);
                                                let _ =
                                                    GetOverlappedResult(h, &mut ov, &mut dummy, 1);
                                            }
                                            break false;
                                        }
                                        let w = unsafe { WaitForSingleObject(ev.0, 100) };
                                        if w == WAIT_OBJECT_0 {
                                            break unsafe {
                                                GetOverlappedResult(h, &mut ov, &mut dummy, 0) != 0
                                            };
                                        }
                                    }
                                }
                                _ => false,
                            }
                        };
                        if !ready || stop_flag.load(Ordering::Relaxed) {
                            unsafe {
                                let _ = DisconnectNamedPipe(h);
                                let _ = CloseHandle(h);
                            }
                            if stop_flag.load(Ordering::Relaxed) {
                                break;
                            }
                            continue;
                        }
                        // Pre-create the next listening instance before spawning the client
                        // thread so concurrent reconnects always have a waiting pipe instance.
                        if pending.is_none()
                            && let Ok(next_h) = create_pipe_instance(&accept_pipe_name, false)
                        {
                            pending = Some(next_h);
                        }
                        let stream = PipeStream {
                            inner: Arc::new(PipeHandle {
                                handle: h,
                                is_server: true,
                                closed: AtomicBool::new(false),
                            }),
                            read_timeout_ms: INFINITE,
                        };
                        let svc = Arc::clone(&service);
                        let _ = std::thread::Builder::new()
                            .name("lens-bridge-conn".into())
                            .spawn(move || handle_pipe_client(stream, svc));
                    }
                    if let Some(leftover) = pending.take() {
                        unsafe {
                            let _ = CloseHandle(leftover);
                        }
                    }
                })
                .map_err(|_| Error::Unavailable("cannot spawn bridge accept thread".into()))?;

            Ok(Self {
                pipe_name,
                endpoint_path,
                stop,
                handle: Some(handle),
                _lock: lock,
            })
        }

        pub fn shutdown(mut self) {
            self.stop_accept_loop();
        }

        fn stop_accept_loop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(h) = self.handle.take() {
                let _ = h.join();
            }
        }
    }

    impl Drop for SocketServer {
        fn drop(&mut self) {
            self.stop_accept_loop();
        }
    }

    fn client_pid(pipe: &PipeHandle) -> Option<u32> {
        if !pipe.is_server {
            return None;
        }
        let mut pid = 0;
        // SAFETY: the server owns the connected instance throughout this query.
        let ok = unsafe { GetNamedPipeClientProcessId(pipe.handle, &mut pid) };
        (ok != 0 && pid != 0).then_some(pid)
    }

    #[test]
    fn connected_pipe_identifies_its_local_client() {
        let name = format!(r"\\.\pipe\lens-peer-{}", std::process::id());
        let server = PipeHandle {
            handle: create_pipe_instance(&name, true).unwrap(),
            is_server: true,
            closed: AtomicBool::new(false),
        };
        let client = connect_pipe(&name).unwrap();
        assert_eq!(client_pid(&server), Some(std::process::id()));
        assert_eq!(client_pid(&client.inner), None);
    }

    fn handle_pipe_client(mut stream: PipeStream, service: Arc<BridgeService>) {
        stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut write_stream = stream.clone();
        let Some(pid) = client_pid(&stream.inner) else {
            return;
        };
        let Some(identity) = negotiate_hello(&mut stream, &mut write_stream, Some(pid), &service)
        else {
            return;
        };
        stream.set_read_timeout(None);
        let cancel_handle = stream.clone();
        run_client_session(stream, write_stream, identity, service, move || {
            cancel_handle.cancel();
        });
    }
}

#[cfg(windows)]
pub use imp::{PipeStream, SocketServer, connect_pipe};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_pipe_name_is_deterministic_and_valid() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();

        let pipe_a1 = windows_pipe_name(dir_a.path());
        let pipe_a2 = windows_pipe_name(dir_a.path());
        let pipe_b = windows_pipe_name(dir_b.path());

        let prefix = r"\\.\pipe\nexus-lens-bridge-";
        assert_eq!(pipe_a1, pipe_a2);
        assert_ne!(pipe_a1, pipe_b);
        assert!(pipe_a1.starts_with(prefix), "unexpected prefix: {pipe_a1}");
        let suffix = &pipe_a1[prefix.len()..];
        assert_eq!(suffix.len(), 16);
        assert!(
            suffix
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
            "suffix must be 16 lowercase hex chars: {suffix}"
        );

        let nested = dir_a.path().join(".").join(".");
        assert_eq!(pipe_a1, windows_pipe_name(&nested));
    }

    #[test]
    fn timeout_completion_preserves_completed_bytes_and_honors_closed_eof() {
        // Completed read/write bytes before CancelIoEx must never be discarded as TimedOut.
        assert_eq!(
            classify_timeout_completion(true, 42, 0, false, true).unwrap(),
            42
        );
        assert_eq!(
            classify_timeout_completion(true, 17, 0, false, false).unwrap(),
            17
        );
        // Cancelled read after shutdown returns EOF instead of hanging or timing out.
        assert_eq!(
            classify_timeout_completion(false, 0, ERROR_OPERATION_ABORTED, true, true).unwrap(),
            0
        );
        // Cancelled read/write due to timeout returns TimedOut when still open.
        assert_eq!(
            classify_timeout_completion(false, 0, ERROR_OPERATION_ABORTED, false, true)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::TimedOut
        );
        assert_eq!(
            classify_timeout_completion(false, 0, ERROR_OPERATION_ABORTED, true, false)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::TimedOut
        );
        // Broken pipe / no data on read maps cleanly to EOF.
        assert_eq!(
            classify_timeout_completion(false, 0, ERROR_BROKEN_PIPE, false, true).unwrap(),
            0
        );
        assert_eq!(
            classify_timeout_completion(false, 0, ERROR_NO_DATA, false, true).unwrap(),
            0
        );
    }

    #[test]
    fn connect_retry_and_accept_backoff_behave_as_bounded() {
        assert_eq!(
            connect_busy_wait_ms(
                ERROR_PIPE_BUSY,
                Duration::from_millis(0),
                CONNECT_RETRY_BUDGET
            ),
            Some(250)
        );
        assert_eq!(
            connect_busy_wait_ms(
                ERROR_PIPE_BUSY,
                Duration::from_millis(1950),
                CONNECT_RETRY_BUDGET
            ),
            Some(50)
        );
        assert_eq!(
            connect_busy_wait_ms(
                ERROR_PIPE_BUSY,
                Duration::from_millis(2000),
                CONNECT_RETRY_BUDGET
            ),
            None
        );
        assert_eq!(
            connect_busy_wait_ms(
                ERROR_BROKEN_PIPE,
                Duration::from_millis(0),
                CONNECT_RETRY_BUDGET
            ),
            None
        );

        let mut b = 0;
        let seq: Vec<u64> = (0..7)
            .map(|_| {
                b = next_accept_retry_backoff_ms(b);
                b
            })
            .collect();
        assert_eq!(seq, vec![10, 20, 40, 80, 160, 250, 250]);
    }
}
