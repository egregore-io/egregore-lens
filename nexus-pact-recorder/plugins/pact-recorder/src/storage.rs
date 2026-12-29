// SPDX-License-Identifier: MIT
//! Agent-scoped v5 `.pact` storage backed directly by `pactree::PactAppendWriter`.

use crate::codec::{
    agent_recording_identity, encode_batch_records, multi_batch_identity, source_identity,
    validate_binding, validate_event,
};
use crate::gap::{encode_gap_record, gap_batch_identity, validate_gap};
use crate::protocol::{
    RecorderError, Result, decode_json, encode_response, is_hex_64, require, require_fields,
    validate_checkpoint, validate_identifier_str,
};
use pactree::{
    PactAppendExtensionBatch, PactAppendFailure, PactAppendOptions, PactAppendOutcome,
    PactAppendReceipt, PactAppendWriter, PactExtensionRecord, PactFileVersion,
    PactMaintenanceReport, PactMemoryOptions,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

pub const AGENT_MANIFEST_VERSION: u64 = 5;
pub const AGENT_PACT_FILENAME: &str = "agent.pact";
pub const SESSION_PACT_FILENAME: &str = "session.pact";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LockError {
    Busy,
    Other,
}

#[cfg(unix)]
mod platform {
    use super::LockError;
    use crate::protocol::{RecorderError, Result, require};
    use std::fs::{self, File, OpenOptions};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    use std::os::unix::io::AsRawFd;
    use std::path::Path;

    pub fn set_private_dir_permissions(path: &Path) {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }

    pub fn set_private_file_permissions(path: &Path) {
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }

    pub fn open_private_new_file(path: &Path) -> std::io::Result<File> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
        Ok(file)
    }

    pub fn check_private_path(path: &Path, is_dir: bool) -> Result<()> {
        let meta = fs::symlink_metadata(path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                RecorderError::new("recording_missing")
            } else {
                RecorderError::new("unsafe_path")
            }
        })?;
        require(!meta.file_type().is_symlink(), "unsafe_path")?;
        if is_dir {
            require(meta.is_dir(), "unsafe_path")?;
        } else {
            require(meta.is_file(), "unsafe_path")?;
        }
        let uid = unsafe { libc::geteuid() };
        require(meta.uid() == uid, "unsafe_path")?;
        require((meta.mode() & 0o077) == 0, "unsafe_path")?;
        Ok(())
    }

    pub fn open_lock_file_nofollow(lock_path: &Path) -> std::io::Result<File> {
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(lock_path)
    }

    pub fn verify_lock_file_handle(file: &File) -> std::result::Result<(u64, u64), &'static str> {
        let meta = file.metadata().map_err(|_| "recording_root_lock_invalid")?;
        let uid = unsafe { libc::geteuid() };
        if !meta.is_file()
            || meta.uid() != uid
            || (meta.mode() & 0o077) != 0
            || meta.nlink() != 1
        {
            return Err("recording_permissions_invalid");
        }
        Ok((meta.dev(), meta.ino()))
    }

    pub fn try_ownership_lock(file: &File) -> std::result::Result<(), LockError> {
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            Ok(())
        } else {
            Err(LockError::Busy)
        }
    }

    pub fn check_fence_identity(
        path: &Path,
        is_dir: bool,
    ) -> std::result::Result<(u64, u64), &'static str> {
        let meta = fs::symlink_metadata(path).map_err(|_| "recording_permissions_invalid")?;
        if meta.file_type().is_symlink() {
            return Err("recording_permissions_invalid");
        }
        if is_dir {
            if !meta.is_dir() {
                return Err("recording_permissions_invalid");
            }
        } else if !meta.is_file() || meta.nlink() != 1 {
            return Err("recording_permissions_invalid");
        }
        let uid = unsafe { libc::geteuid() };
        if meta.uid() != uid || (meta.mode() & 0o077) != 0 {
            return Err("recording_permissions_invalid");
        }
        Ok((meta.dev(), meta.ino()))
    }

    pub fn try_root_fence_lock(file: &File) -> std::result::Result<(), LockError> {
        let fl = libc::flock {
            l_type: libc::F_WRLCK as i16,
            l_whence: libc::SEEK_SET as i16,
            l_start: 0,
            l_len: 0,
            l_pid: 0,
        };
        let rc = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_SETLK, &fl) };
        if rc == 0 {
            Ok(())
        } else {
            let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            if err == libc::EACCES || err == libc::EAGAIN {
                Err(LockError::Busy)
            } else {
                Err(LockError::Other)
            }
        }
    }

    pub fn sync_dir(dir: &Path) {
        if let Ok(d) = File::open(dir) {
            let _ = d.sync_all();
        }
    }
}

/// Pure SID ownership predicate shared across production Windows checks and cross-platform tests.
///
/// Accepts `file_owner_sid` strictly when it equals the calling process token's `TokenUser` SID
/// or the calling process token's own `TokenOwner` SID (which equals `BUILTIN\Administrators`
/// only when *this* process is elevated, and equals `TokenUser` when non-elevated). Never accepts
/// an arbitrary well-known administrator SID.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn owner_sid_matches_current_token(
    file_owner_sid: &[u8],
    token_user_sid: &[u8],
    token_owner_sid: &[u8],
) -> bool {
    !file_owner_sid.is_empty()
        && (file_owner_sid == token_user_sid || file_owner_sid == token_owner_sid)
}

#[cfg(windows)]
mod platform {
    use super::LockError;
    use crate::protocol::{RecorderError, Result, require};
    use std::fs::{self, File, OpenOptions};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::Path;
    use windows_sys::Win32::Foundation::{
        ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION, ERROR_SUCCESS, GENERIC_ALL, HANDLE,
        INVALID_HANDLE_VALUE, LocalFree,
    };
    use windows_sys::Win32::Security::Authorization::{
        EXPLICIT_ACCESS_W, GetSecurityInfo, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT,
        SetEntriesInAclW, SetSecurityInfo, TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        ACL, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, GetLengthSid, GetTokenInformation,
        IsValidSid, OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, TOKEN_OWNER, TOKEN_QUERY,
        TOKEN_USER, TokenOwner, TokenUser,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        GetFileInformationByHandle, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, LockFileEx,
        OPEN_EXISTING, READ_CONTROL, WRITE_DAC,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    fn to_wide_null(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    struct CurrentTokenSids {
        user_buf: Vec<u64>,
        owner_buf: Vec<u64>,
    }

    fn query_token_info_buf(token: HANDLE, class: i32) -> std::result::Result<Vec<u64>, &'static str> {
        let mut needed: u32 = 0;
        // SAFETY: querying required byte length with null output buffer.
        unsafe {
            GetTokenInformation(token, class, std::ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            return Err("unsafe_path");
        }
        let words = (needed as usize).div_ceil(std::mem::size_of::<u64>());
        let mut buf = vec![0u64; words.max(1)];
        let buf_bytes = (buf.len() * std::mem::size_of::<u64>()) as u32;
        // SAFETY: `buf` is 8-byte aligned and at least `needed` bytes long.
        let ok = unsafe {
            GetTokenInformation(
                token,
                class,
                buf.as_mut_ptr().cast(),
                buf_bytes,
                &mut needed,
            )
        };
        if ok == 0 {
            return Err("unsafe_path");
        }
        Ok(buf)
    }

    fn sid_to_bytes(sid: PSID) -> Option<Vec<u8>> {
        if sid.is_null() {
            return None;
        }
        // SAFETY: validating SID before reading its length and bytes.
        if unsafe { IsValidSid(sid) } == 0 {
            return None;
        }
        let len = unsafe { GetLengthSid(sid) } as usize;
        if len == 0 {
            return None;
        }
        // SAFETY: `sid` is a valid Win32 SID of `len` bytes.
        Some(unsafe { std::slice::from_raw_parts(sid.cast::<u8>(), len).to_vec() })
    }

    impl CurrentTokenSids {
        fn query() -> std::result::Result<Self, &'static str> {
            let mut token: HANDLE = std::ptr::null_mut();
            // SAFETY: `GetCurrentProcess` returns a pseudo-handle valid for the calling process.
            let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
            if ok == 0 || token.is_null() {
                return Err("unsafe_path");
            }
            // SAFETY: `token` is a newly opened kernel handle owned by this scope.
            let _token_guard = unsafe { OwnedHandle::from_raw_handle(token) };

            let user_buf = query_token_info_buf(token, TokenUser)?;
            let owner_buf = query_token_info_buf(token, TokenOwner)?;
            let sids = Self { user_buf, owner_buf };
            if sid_to_bytes(sids.user_sid()).is_none() || sid_to_bytes(sids.owner_sid()).is_none() {
                return Err("unsafe_path");
            }
            Ok(sids)
        }

        fn user_sid(&self) -> PSID {
            // SAFETY: `user_buf` holds a valid `TOKEN_USER` populated by `GetTokenInformation`.
            unsafe { (*(self.user_buf.as_ptr().cast::<TOKEN_USER>())).User.Sid }
        }

        fn owner_sid(&self) -> PSID {
            // SAFETY: `owner_buf` holds a valid `TOKEN_OWNER` populated by `GetTokenInformation`.
            unsafe { (*(self.owner_buf.as_ptr().cast::<TOKEN_OWNER>())).Owner }
        }

        fn matches_file_owner(&self, file_owner_sid: PSID) -> bool {
            let (Some(file_bytes), Some(user_bytes), Some(owner_bytes)) = (
                sid_to_bytes(file_owner_sid),
                sid_to_bytes(self.user_sid()),
                sid_to_bytes(self.owner_sid()),
            ) else {
                return false;
            };
            super::owner_sid_matches_current_token(&file_bytes, &user_bytes, &owner_bytes)
        }
    }

    fn verify_handle_owned_by_current_user(handle: HANDLE) -> std::result::Result<(), &'static str> {
        let token_sids = CurrentTokenSids::query()?;
        let mut owner_sid: PSID = std::ptr::null_mut();
        let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
        // SAFETY: querying owner SID for a valid open file/directory handle.
        let status = unsafe {
            GetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION,
                &mut owner_sid,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut sd,
            )
        };
        if status != ERROR_SUCCESS {
            return Err("unsafe_path");
        }
        let matches = token_sids.matches_file_owner(owner_sid);
        if !sd.is_null() {
            // SAFETY: `sd` was allocated by `GetSecurityInfo` and must be freed via `LocalFree`.
            unsafe {
                LocalFree(sd);
            }
        }
        if matches { Ok(()) } else { Err("unsafe_path") }
    }

    fn apply_private_dacl_to_handle(handle: HANDLE, inherit_for_dir: bool) -> bool {
        let Ok(token_sids) = CurrentTokenSids::query() else {
            return false;
        };
        let current_sid = token_sids.user_sid();
        let inheritance = if inherit_for_dir {
            CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE
        } else {
            0
        };
        let mut ea = EXPLICIT_ACCESS_W {
            grfAccessPermissions: GENERIC_ALL,
            grfAccessMode: GRANT_ACCESS,
            grfInheritance: inheritance,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_USER,
                ptstrName: current_sid.cast(),
            },
        };
        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        // SAFETY: building a single-ACE DACL granting `GENERIC_ALL` strictly to current user SID.
        let acl_rc = unsafe { SetEntriesInAclW(1, &mut ea, std::ptr::null(), &mut new_dacl) };
        if acl_rc != ERROR_SUCCESS || new_dacl.is_null() {
            return false;
        }
        // SAFETY: setting a protected DACL (disabling foreign inherited ACEs) on the open handle.
        let set_rc = unsafe {
            SetSecurityInfo(
                handle,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                new_dacl,
                std::ptr::null_mut(),
            )
        };
        // SAFETY: `new_dacl` was allocated by `SetEntriesInAclW` and must be freed via `LocalFree`.
        unsafe {
            LocalFree(new_dacl.cast());
        }
        set_rc == ERROR_SUCCESS
    }

    fn open_nofollow_handle(path: &Path, access: u32) -> std::io::Result<OwnedHandle> {
        let wide = to_wide_null(path);
        // SAFETY: valid NUL-terminated UTF-16 path passed to `CreateFileW` without following reparse points.
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                access,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `handle` is a valid newly opened Win32 handle.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    fn handle_file_info(handle: HANDLE) -> std::result::Result<BY_HANDLE_FILE_INFORMATION, &'static str> {
        // SAFETY: zero-initialized Win32 struct filled by `GetFileInformationByHandle`.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
        if ok == 0 {
            return Err("unsafe_path");
        }
        Ok(info)
    }

    fn file_identity_from_info(info: &BY_HANDLE_FILE_INFORMATION) -> (u64, u64) {
        let vol = u64::from(info.dwVolumeSerialNumber);
        let idx = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
        (vol, idx)
    }

    pub fn set_private_dir_permissions(path: &Path) {
        if let Ok(handle) = open_nofollow_handle(path, READ_CONTROL | WRITE_DAC) {
            let _ = apply_private_dacl_to_handle(handle.as_raw_handle(), true);
        }
    }

    pub fn set_private_file_permissions(path: &Path) {
        if let Ok(handle) = open_nofollow_handle(path, READ_CONTROL | WRITE_DAC) {
            let _ = apply_private_dacl_to_handle(handle.as_raw_handle(), false);
        }
    }

    pub fn open_private_new_file(path: &Path) -> std::io::Result<File> {
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        set_private_file_permissions(path);
        Ok(file)
    }

    pub fn check_private_path(path: &Path, is_dir: bool) -> Result<()> {
        let meta = fs::symlink_metadata(path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                RecorderError::new("recording_missing")
            } else {
                RecorderError::new("unsafe_path")
            }
        })?;
        require(
            !meta.file_type().is_symlink()
                && (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) == 0,
            "unsafe_path",
        )?;
        if is_dir {
            require(meta.is_dir(), "unsafe_path")?;
        } else {
            require(meta.is_file(), "unsafe_path")?;
        }
        let handle = open_nofollow_handle(path, READ_CONTROL | FILE_READ_ATTRIBUTES)
            .map_err(|_| RecorderError::new("unsafe_path"))?;
        let info = handle_file_info(handle.as_raw_handle())
            .map_err(|_| RecorderError::new("unsafe_path"))?;
        require(
            (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0,
            "unsafe_path",
        )?;
        let handle_is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        require(handle_is_dir == is_dir, "unsafe_path")?;
        verify_handle_owned_by_current_user(handle.as_raw_handle())
            .map_err(|_| RecorderError::new("unsafe_path"))?;
        Ok(())
    }

    pub fn open_lock_file_nofollow(lock_path: &Path) -> std::io::Result<File> {
        let existed = fs::symlink_metadata(lock_path).is_ok();
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(lock_path)?;
        if !existed {
            set_private_file_permissions(lock_path);
        }
        Ok(file)
    }

    pub fn verify_lock_file_handle(file: &File) -> std::result::Result<(u64, u64), &'static str> {
        let handle = file.as_raw_handle();
        let info = handle_file_info(handle).map_err(|_| "recording_root_lock_invalid")?;
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
            || info.nNumberOfLinks != 1
        {
            return Err("recording_permissions_invalid");
        }
        verify_handle_owned_by_current_user(handle).map_err(|_| "recording_permissions_invalid")?;
        Ok(file_identity_from_info(&info))
    }

    fn try_lock_file_exclusive_nonblocking(file: &File) -> std::result::Result<(), LockError> {
        // SAFETY: zero-initialized `OVERLAPPED` specifies offset 0 for whole-file exclusive lock.
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            LockFileEx(
                file.as_raw_handle(),
                LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                0,
                u32::MAX,
                u32::MAX,
                &mut overlapped,
            )
        };
        if ok != 0 {
            Ok(())
        } else {
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(0) as u32;
            if err == ERROR_LOCK_VIOLATION || err == ERROR_SHARING_VIOLATION {
                Err(LockError::Busy)
            } else {
                Err(LockError::Other)
            }
        }
    }

    pub fn try_ownership_lock(file: &File) -> std::result::Result<(), LockError> {
        try_lock_file_exclusive_nonblocking(file)
    }

    pub fn check_fence_identity(
        path: &Path,
        is_dir: bool,
    ) -> std::result::Result<(u64, u64), &'static str> {
        let meta = fs::symlink_metadata(path).map_err(|_| "recording_permissions_invalid")?;
        if meta.file_type().is_symlink()
            || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        {
            return Err("recording_permissions_invalid");
        }
        let handle = open_nofollow_handle(path, READ_CONTROL | FILE_READ_ATTRIBUTES)
            .map_err(|_| "recording_permissions_invalid")?;
        let info = handle_file_info(handle.as_raw_handle())
            .map_err(|_| "recording_permissions_invalid")?;
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err("recording_permissions_invalid");
        }
        let handle_is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if is_dir {
            if !handle_is_dir {
                return Err("recording_permissions_invalid");
            }
        } else if handle_is_dir || info.nNumberOfLinks != 1 {
            return Err("recording_permissions_invalid");
        }
        verify_handle_owned_by_current_user(handle.as_raw_handle())
            .map_err(|_| "recording_permissions_invalid")?;
        Ok(file_identity_from_info(&info))
    }

    pub fn try_root_fence_lock(file: &File) -> std::result::Result<(), LockError> {
        try_lock_file_exclusive_nonblocking(file)
    }

    pub fn sync_dir(_dir: &Path) {
        // Windows does not expose POSIX directory fsync; file durability is ensured via
        // `File::sync_all()` prior to atomic rename.
    }
}

pub fn set_private_dir_permissions(path: &Path) {
    platform::set_private_dir_permissions(path);
}

pub fn open_private_new_file(path: &Path) -> std::io::Result<File> {
    platform::open_private_new_file(path)
}

pub fn check_private_path(path: &Path, is_dir: bool) -> Result<()> {
    platform::check_private_path(path, is_dir)
}

pub fn prepare_root(root: &Path, create: bool) -> Result<PathBuf> {
    require(root.is_absolute(), "unsafe_path")?;
    require(
        !root
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir)),
        "unsafe_path",
    )?;
    if create && !root.exists() {
        fs::create_dir_all(root).map_err(|_| RecorderError::new("unsafe_path"))?;
        platform::set_private_dir_permissions(root);
    }
    check_private_path(root, true)?;
    Ok(root.to_path_buf())
}

pub fn atomic_write_private_json(path: &Path, value: &Value) -> Result<()> {
    let bytes = encode_response(value)?;
    let parent = path
        .parent()
        .ok_or_else(|| RecorderError::new("unsafe_path"))?;
    let tmp_name = format!(
        ".{}.{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("json"),
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path = parent.join(tmp_name);
    let mut file = platform::open_private_new_file(&tmp_path)
        .map_err(|_| RecorderError::new("recorder_failure"))?;
    let write_res = (|| -> std::io::Result<()> {
        use std::io::Write as _;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err(RecorderError::new("recorder_failure"));
    }
    drop(file);
    if fs::rename(&tmp_path, path).is_err() {
        let _ = fs::remove_file(&tmp_path);
        return Err(RecorderError::new("recorder_failure"));
    }
    sync_dir(parent);
    Ok(())
}

fn sync_dir(dir: &Path) {
    platform::sync_dir(dir);
}

pub struct OwnershipLock {
    _file: File,
}

impl OwnershipLock {
    pub fn acquire(directory: &Path) -> Result<Self> {
        let lock_path = directory.join(".lock");
        let file = platform::open_lock_file_nofollow(&lock_path)
            .map_err(|_| RecorderError::new("recording_locked"))?;
        platform::verify_lock_file_handle(&file).map_err(|_| RecorderError::new("unsafe_path"))?;
        if platform::try_ownership_lock(&file).is_err() {
            return Err(RecorderError::new("recording_locked"));
        }
        Ok(Self { _file: file })
    }
}

pub fn validate_agent_manifest(
    value: &Value,
    directory: &Path,
    recording_id: &str,
    gateway: Option<&str>,
    agent_id: Option<&str>,
) -> Result<()> {
    let obj = value
        .as_object()
        .ok_or_else(|| RecorderError::new("corrupt_state"))?;
    let required = [
        "version",
        "recording_id",
        "gateway",
        "agent_id",
        "native_path",
        "file_identity",
        "branch_id",
    ];
    for key in required {
        require(obj.contains_key(key), "corrupt_state")?;
    }
    for key in obj.keys() {
        require(
            required.contains(&key.as_str()) || key == "session_branches",
            "corrupt_state",
        )?;
    }
    require(
        obj["version"].as_u64() == Some(AGENT_MANIFEST_VERSION),
        "corrupt_state",
    )?;
    require(
        obj["recording_id"].as_str() == Some(recording_id),
        "binding_mismatch",
    )?;
    let m_gw = obj["gateway"]
        .as_str()
        .ok_or_else(|| RecorderError::new("binding_mismatch"))?;
    let m_agent = obj["agent_id"]
        .as_str()
        .ok_or_else(|| RecorderError::new("binding_mismatch"))?;
    validate_binding(&json!({
        "gateway": m_gw,
        "agentId": m_agent,
        "sessionId": "configuration",
    }))?;
    if let Some(gw) = gateway {
        require(m_gw == gw, "binding_mismatch")?;
    }
    if let Some(aid) = agent_id {
        require(m_agent == aid, "binding_mismatch")?;
    }
    require(
        agent_recording_identity(m_gw, m_agent)? == recording_id,
        "binding_mismatch",
    )?;
    let expected_native = directory.join("pact").join(AGENT_PACT_FILENAME);
    require(
        obj["native_path"].as_str() == expected_native.to_str()
            && obj["branch_id"].as_str() == Some("main"),
        "binding_mismatch",
    )?;
    let fid = obj["file_identity"]
        .as_str()
        .ok_or_else(|| RecorderError::new("corrupt_state"))?;
    require(is_hex_64(fid), "corrupt_state")?;
    if let Some(sb) = obj.get("session_branches") {
        let sb_obj = sb
            .as_object()
            .ok_or_else(|| RecorderError::new("corrupt_state"))?;
        for (k, v) in sb_obj {
            validate_identifier_str(k, false)?;
            let bv = v
                .as_str()
                .ok_or_else(|| RecorderError::new("corrupt_state"))?;
            validate_identifier_str(bv, false)?;
        }
    }
    Ok(())
}

pub fn validate_legacy_session_manifest(
    value: &Value,
    directory: &Path,
    recording_id: &str,
    source: &str,
) -> Result<()> {
    let obj = value
        .as_object()
        .ok_or_else(|| RecorderError::new("corrupt_state"))?;
    require_fields(
        obj,
        &[
            "version",
            "recording_id",
            "source",
            "native_path",
            "file_identity",
            "branch_id",
        ],
    )
    .map_err(|_| RecorderError::new("corrupt_state"))?;
    let ver = obj["version"]
        .as_u64()
        .ok_or_else(|| RecorderError::new("corrupt_state"))?;
    require(matches!(ver, 1 | 2 | 3 | 4), "corrupt_state")?;
    require(
        obj["recording_id"].as_str() == Some(recording_id)
            && obj["source"].as_str() == Some(source)
            && obj["branch_id"].as_str() == Some("main"),
        "binding_mismatch",
    )?;
    let expected_native = directory.join("pact").join(SESSION_PACT_FILENAME);
    require(
        obj["native_path"].as_str() == expected_native.to_str(),
        "binding_mismatch",
    )?;
    let fid = obj["file_identity"]
        .as_str()
        .ok_or_else(|| RecorderError::new("corrupt_state"))?;
    require(is_hex_64(fid), "corrupt_state")?;
    Ok(())
}

pub fn read_json_file(path: &Path, limit: usize) -> Result<Value> {
    check_private_path(path, false)?;
    let bytes = fs::read(path).map_err(|_| RecorderError::new("corrupt_state"))?;
    require(bytes.len() <= limit, "corrupt_state")?;
    decode_json(&bytes).map_err(|_| RecorderError::new("corrupt_state"))
}

fn version_to_json(v: &PactFileVersion) -> Value {
    json!({
        "file_identity": hex::encode(v.file_identity),
        "generation": v.generation,
        "branch_id": v.branch_id,
        "revision": v.revision,
    })
}

fn receipt_to_json(r: &PactAppendReceipt) -> Value {
    json!({
        "version": version_to_json(&r.version),
        "transaction_id": r.transaction_id,
        "source": r.source,
        "batch_id": r.batch_id,
        "request_digest": hex::encode(r.request_digest),
        "checkpoint": r.checkpoint,
        "row_ids": r.row_ids,
    })
}

fn map_append_failure(err: PactAppendFailure) -> RecorderError {
    match err.category() {
        "idempotency_conflict" => RecorderError::new("idempotency_conflict"),
        "stale_version" | "checkpoint_mismatch" | "version_conflict" => {
            RecorderError::new("stale_version")
        }
        "invalid_input" => RecorderError::new("invalid_request"),
        "resource_unavailable" => RecorderError::new("recording_locked"),
        _ => RecorderError::new("recorder_failure"),
    }
}

fn values_to_extension_records(records: Vec<Value>) -> Result<Vec<PactExtensionRecord>> {
    records
        .into_iter()
        .map(|v| serde_json::from_value(v).map_err(|_| RecorderError::new("invalid_request")))
        .collect()
}

fn check_fence_identity(path: &Path, is_dir: bool) -> std::result::Result<(u64, u64), &'static str> {
    platform::check_fence_identity(path, is_dir)
}

/// Process-lifetime exclusive OS write lock on `<root>/.gateway-owner.sqlite3`.
/// Whole-file exclusive locking (`fcntl(F_SETLK)` on Unix, `LockFileEx` on Windows) conflicts
/// cleanly with both SQLite `BEGIN EXCLUSIVE` and other Rust `root-fence` processes.
pub fn run_root_fence(root: &Path, lock_file: &str) -> i32 {
    use std::io::Write as _;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant};

    let fail_code = |code: &str| -> i32 {
        let _ = writeln!(std::io::stdout(), "{code}");
        let _ = std::io::stdout().flush();
        1
    };

    if lock_file.is_empty()
        || lock_file == "."
        || lock_file == ".."
        || lock_file.contains('/')
        || lock_file.contains('\\')
        || lock_file.contains('\0')
    {
        return fail_code("recording_root_lock_invalid");
    }

    let root_id = match check_fence_identity(root, true) {
        Ok(id) => id,
        Err(code) => return fail_code(code),
    };

    let lock_path = root.join(lock_file);
    for suffix in ["", "-journal", "-wal", "-shm"] {
        let cand = root.join(format!("{lock_file}{suffix}"));
        if fs::symlink_metadata(&cand).is_ok() {
            if let Err(code) = check_fence_identity(&cand, false) {
                return fail_code(code);
            }
        }
    }

    let file = match platform::open_lock_file_nofollow(&lock_path) {
        Ok(f) => f,
        Err(_) => return fail_code("recording_root_lock_invalid"),
    };
    let lock_id = match platform::verify_lock_file_handle(&file) {
        Ok(id) => id,
        Err(code) => return fail_code(code),
    };
    let _ = file.sync_all();

    if check_fence_identity(&lock_path, false).ok() != Some(lock_id)
        || check_fence_identity(root, true).ok() != Some(root_id)
    {
        return fail_code("recording_root_owner_changed");
    }

    // 1.0s busy retry loop matching ownership fence semantics.
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match platform::try_root_fence_lock(&file) {
            Ok(()) => break,
            Err(LockError::Busy) => {
                if Instant::now() >= deadline {
                    return fail_code("recording_root_owned_or_abandoned");
                }
                if check_fence_identity(&lock_path, false).ok() != Some(lock_id)
                    || check_fence_identity(root, true).ok() != Some(root_id)
                {
                    return fail_code("recording_root_owner_changed");
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(LockError::Other) => return fail_code("recording_root_lock_invalid"),
        }
    }

    if check_fence_identity(&lock_path, false).ok() != Some(lock_id) {
        return fail_code("recording_root_owner_changed");
    }

    if writeln!(std::io::stdout(), "ready").is_err() || std::io::stdout().flush().is_err() {
        return 1;
    }

    let finished = Arc::new(AtomicBool::new(false));
    let finished_bg = Arc::clone(&finished);
    let _watcher = std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut buf = [0u8; 64];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => continue,
            }
        }
        finished_bg.store(true, Ordering::Release);
    });

    while !finished.load(Ordering::Acquire) {
        std::thread::sleep(Duration::from_millis(100));
        if finished.load(Ordering::Acquire) {
            break;
        }
        if check_fence_identity(&lock_path, false).ok() != Some(lock_id)
            || check_fence_identity(root, true).ok() != Some(root_id)
        {
            drop(file);
            return 1;
        }
    }
    drop(file);
    0
}

pub struct AgentHookRecorder {
    pub generation: String,
    _lock: OwnershipLock,
    writer: PactAppendWriter,
    checkpoints: HashMap<String, Option<String>>,
}

impl AgentHookRecorder {
    pub fn open_or_create(
        root: &Path,
        gateway: &str,
        agent_id: &str,
        generation: &str,
    ) -> Result<Self> {
        let root = prepare_root(root, true)?;
        let recording_id = agent_recording_identity(gateway, agent_id)?;
        validate_identifier_str(&recording_id, true)?;
        let directory = root.join(&recording_id);
        let pact_dir = directory.join("pact");
        let pact_path = pact_dir.join(AGENT_PACT_FILENAME);
        let manifest_path = directory.join("manifest.json");

        let creating = !directory.exists();
        if creating {
            fs::create_dir(&directory).map_err(|_| RecorderError::new("recorder_failure"))?;
            platform::set_private_dir_permissions(&directory);
            sync_dir(&root);
            fs::create_dir(&pact_dir).map_err(|_| RecorderError::new("recorder_failure"))?;
            platform::set_private_dir_permissions(&pact_dir);
            sync_dir(&directory);
        } else {
            check_private_path(&directory, true)?;
            check_private_path(&pact_dir, true)?;
            check_private_path(&pact_path, false)?;
            let manifest = read_json_file(&manifest_path, 16_384)?;
            validate_agent_manifest(
                &manifest,
                &directory,
                &recording_id,
                Some(gateway),
                Some(agent_id),
            )?;
        }

        let lock = OwnershipLock::acquire(&directory)?;
        let options = PactAppendOptions {
            derived_depth: true,
        };
        let mut writer = PactAppendWriter::open_with_options(
            &pact_path,
            "main",
            PactMemoryOptions::default(),
            options,
        )
        .map_err(map_append_failure)?;
        writer.set_automatic_maintenance(false);

        if creating {
            platform::set_private_file_permissions(&pact_path);
            sync_dir(&pact_dir);
            let version = writer.version();
            let manifest = json!({
                "version": AGENT_MANIFEST_VERSION,
                "recording_id": recording_id,
                "gateway": gateway,
                "agent_id": agent_id,
                "native_path": pact_path.to_str().ok_or_else(|| RecorderError::new("unsafe_path"))?,
                "file_identity": hex::encode(version.file_identity),
                "branch_id": "main",
            });
            atomic_write_private_json(&manifest_path, &manifest)?;
        } else {
            let manifest = read_json_file(&manifest_path, 16_384)?;
            let expected_fid = hex::encode(writer.version().file_identity);
            require(
                manifest["file_identity"].as_str() == Some(expected_fid.as_str()),
                "native_binding_mismatch",
            )?;
        }

        Ok(Self {
            generation: generation.to_string(),
            _lock: lock,
            writer,
            checkpoints: HashMap::new(),
        })
    }

    pub fn pact_path(&self) -> &Path {
        self.writer.path()
    }

    pub fn maintain_cancelable(
        &mut self,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> std::result::Result<PactMaintenanceReport, PactAppendFailure> {
        self.writer.maintain_cancelable(cancel)
    }

    fn current_checkpoint(&mut self, source: &str) -> Result<Option<String>> {
        if let Some(cp) = self.checkpoints.get(source) {
            return Ok(cp.clone());
        }
        let cp = self
            .writer
            .checkpoint(source)
            .map_err(map_append_failure)?;
        self.checkpoints.insert(source.to_string(), cp.clone());
        Ok(cp)
    }

    pub fn record(&mut self, binding: &Value, event: &Value) -> Result<Value> {
        let normalized = validate_event(event, binding)?;
        self.record_batch(binding, &[normalized], None)
    }

    pub fn record_batch(
        &mut self,
        binding: &Value,
        events: &[Value],
        checkpoint: Option<&str>,
    ) -> Result<Value> {
        validate_binding(binding)?;
        if let Some(cp) = checkpoint {
            validate_checkpoint(&Value::String(cp.to_string()))?;
        }
        let source = source_identity(binding)?;
        let (normalized, raw_records) = encode_batch_records(binding, events, &self.generation)?;
        let batch_id = multi_batch_identity(binding, &normalized)?;
        let prev_cp = self.current_checkpoint(&source)?;
        let next_cp = checkpoint.map(|s| s.to_string()).or_else(|| prev_cp.clone());
        let records = values_to_extension_records(raw_records)?;

        let batch = PactAppendExtensionBatch {
            source: source.clone(),
            batch_id,
            expected: self.writer.version().clone(),
            previous_checkpoint: prev_cp,
            checkpoint: next_cp.clone(),
            records,
        };
        let outcome = self
            .writer
            .append_extensions(batch)
            .map_err(map_append_failure)?;
        let (status, receipt) = match outcome {
            PactAppendOutcome::Committed(r) => {
                self.checkpoints.insert(source, next_cp);
                ("committed", r)
            }
            PactAppendOutcome::AlreadyCommitted(r) => ("already_committed", r),
        };
        Ok(json!({
            "status": status,
            "receipt": receipt_to_json(&receipt),
        }))
    }

    pub fn record_gap(
        &mut self,
        binding: &Value,
        gap: &Value,
        checkpoint: Option<&str>,
    ) -> Result<Value> {
        validate_binding(binding)?;
        if let Some(cp) = checkpoint {
            validate_checkpoint(&Value::String(cp.to_string()))?;
        }
        let normalized = validate_gap(gap)?;
        let gap_id = normalized["gapId"]
            .as_str()
            .ok_or_else(|| RecorderError::new("invalid_request"))?;
        let source = source_identity(binding)?;
        let batch_id = gap_batch_identity(binding, gap_id)?;
        let record_val = encode_gap_record(binding, &normalized, &self.generation)?;
        let records = values_to_extension_records(vec![record_val])?;
        let prev_cp = self.current_checkpoint(&source)?;
        let next_cp = checkpoint.map(|s| s.to_string()).or_else(|| prev_cp.clone());

        let batch = PactAppendExtensionBatch {
            source: source.clone(),
            batch_id,
            expected: self.writer.version().clone(),
            previous_checkpoint: prev_cp,
            checkpoint: next_cp.clone(),
            records,
        };
        let outcome = self
            .writer
            .append_extensions(batch)
            .map_err(map_append_failure)?;
        let (status, receipt) = match outcome {
            PactAppendOutcome::Committed(r) => {
                self.checkpoints.insert(source, next_cp);
                ("committed", r)
            }
            PactAppendOutcome::AlreadyCommitted(r) => ("already_committed", r),
        };
        Ok(json!({
            "status": status,
            "receipt": receipt_to_json(&receipt),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ownership_lock_enforces_exclusive_contention_and_releases_on_drop() {
        let tmp = tempfile::tempdir().expect("tempdir");
        set_private_dir_permissions(tmp.path());
        check_private_path(tmp.path(), true).expect("private dir valid");

        let lock1 = OwnershipLock::acquire(tmp.path()).expect("first lock succeeds");
        let second = OwnershipLock::acquire(tmp.path());
        assert!(
            matches!(second, Err(ref e) if e.code == "recording_locked"),
            "second lock on same directory must fail closed with recording_locked"
        );
        drop(lock1);

        let lock2 = OwnershipLock::acquire(tmp.path()).expect("lock reacquires after drop");
        drop(lock2);
    }

    #[test]
    fn atomic_write_private_json_persists_and_overwrites_cleanly() {
        let tmp = tempfile::tempdir().expect("tempdir");
        set_private_dir_permissions(tmp.path());
        let file = tmp.path().join("manifest.json");

        atomic_write_private_json(&file, &json!({ "version": 5, "step": "one" }))
            .expect("initial write");
        assert_eq!(read_json_file(&file, 4096).unwrap()["step"], "one");

        atomic_write_private_json(&file, &json!({ "version": 5, "step": "two" }))
            .expect("overwrite write");
        assert_eq!(read_json_file(&file, 4096).unwrap()["step"], "two");
    }

    #[test]
    fn windows_owner_check_handles_non_elevated_and_elevated_token_owner_strictly() {
        let user_sid = b"S-1-5-21-1000-2000-3000-1001";
        let other_user_sid = b"S-1-5-21-1000-2000-3000-1002";
        let builtin_admins_sid = b"S-1-5-32-544";
        let system_sid = b"S-1-5-18";

        // Non-elevated token: TokenOwner == TokenUser; BUILTIN\Administrators must be REJECTED.
        assert!(owner_sid_matches_current_token(user_sid, user_sid, user_sid));
        assert!(!owner_sid_matches_current_token(
            builtin_admins_sid,
            user_sid,
            user_sid
        ));
        assert!(!owner_sid_matches_current_token(
            other_user_sid,
            user_sid,
            user_sid
        ));
        assert!(!owner_sid_matches_current_token(b"", user_sid, user_sid));

        // Elevated token: TokenOwner == BUILTIN\Administrators; both TokenUser and TokenOwner
        // are accepted, while foreign users and SYSTEM remain REJECTED.
        assert!(owner_sid_matches_current_token(
            user_sid,
            user_sid,
            builtin_admins_sid
        ));
        assert!(owner_sid_matches_current_token(
            builtin_admins_sid,
            user_sid,
            builtin_admins_sid
        ));
        assert!(!owner_sid_matches_current_token(
            other_user_sid,
            user_sid,
            builtin_admins_sid
        ));
        assert!(!owner_sid_matches_current_token(
            system_sid,
            user_sid,
            builtin_admins_sid
        ));
    }
}
