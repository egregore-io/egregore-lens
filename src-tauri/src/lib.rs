// Egregore Lens — Rust → Python extension module.
//
// Compiled as cdylib, exposed to Python as `lens.ext_mod` via the
// `[project.entry-points.pytauri] ext_mod = "lens.ext_mod"` line in
// src-tauri/pyproject.toml. Python supplies the invoke_handler from the
// `Commands` registry; Rust just hands over the base Builder.
//
// Custom pyfunctions live alongside the pytauri exports. `shell_run` is
// the seam egregore's TauriShellBackend uses — same shape as a Python
// subprocess.run, but the fork happens in Rust so the child is owned by
// the desktop process tree, not by Python. Sets up the spot to add
// streaming / permission scoping later without changing the call site.

use pyo3::prelude::*;
use pyo3::types::PyDict;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

mod lens_projection_from_pact;

pub fn tauri_generate_context() -> tauri::Context {
    tauri::generate_context!()
}

/// Synchronously execute a shell command. Returns
/// `{stdout, stderr, exit_code}`; never raises. Timeouts produce
/// `exit_code = -1` with stderr describing the timeout, mirroring the
/// SubprocessBackend contract on the Python side.
fn shell_run_impl(
    command: String,
    cwd: String,
    timeout_secs: u64,
    shell_executable: String,
) -> (String, String, i32) {
    // Spawn via the configured shell so `command` can use shell features
    // (pipes, &&, $(), the cwd-marker wrapper Shell.execute appends).
    let mut child = match Command::new(&shell_executable)
        .arg("-c")
        .arg(&command)
        .current_dir(&cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return (
                String::new(),
                format!(
                    "Backend execution error: failed to spawn shell ({}): {}",
                    shell_executable, e
                ),
                -1,
            );
        }
    };

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.max(1));
    // Poll loop — std::process::Child has no native timed wait. Try wait
    // every 50ms; kill on overrun. 50ms keeps quick commands snappy
    // without burning CPU.
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                return (String::new(), format!("Backend wait error: {}", e), -1);
            }
        }
    };

    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = std::io::Read::read_to_string(&mut out, &mut stdout);
    }
    if let Some(mut err) = child.stderr.take() {
        let _ = std::io::Read::read_to_string(&mut err, &mut stderr);
    }

    let exit_code = match exit_status {
        Some(s) => s.code().unwrap_or(-1),
        None => {
            // Timed out — match SubprocessBackend's message shape.
            stderr = format!("Command timed out after {}s\n{}", timeout_secs, stderr);
            -1
        }
    };

    (stdout, stderr, exit_code)
}

#[pymodule(gil_used = false)]
#[pyo3(name = "ext_mod")]
pub mod ext_mod {
    use super::*;

    #[pymodule_init]
    fn init(module: &Bound<'_, PyModule>) -> PyResult<()> {
        pytauri::pymodule_export(
            module,
            |_args, _kwargs| Ok(tauri_generate_context()),
            |_args, _kwargs| Ok(tauri::Builder::default()),
        )
    }

    /// Execute a shell command from Python. Returns a dict so callers
    /// can grab `result["stdout"]` etc. without crossing the FFI for
    /// each field. GIL released while the subprocess runs so the rest
    /// of Python (event loop, hooks, scaffold rendering) stays
    /// responsive on long commands.
    #[pyfunction]
    #[pyo3(signature = (command, cwd, timeout_secs, shell_executable = "/bin/bash".to_string()))]
    fn shell_run<'py>(
        py: Python<'py>,
        command: String,
        cwd: String,
        timeout_secs: u64,
        shell_executable: String,
    ) -> PyResult<Bound<'py, PyDict>> {
        let (stdout, stderr, exit_code) =
            py.allow_threads(|| shell_run_impl(command, cwd, timeout_secs, shell_executable));
        let dict = PyDict::new(py);
        dict.set_item("stdout", stdout)?;
        dict.set_item("stderr", stderr)?;
        dict.set_item("exit_code", exit_code)?;
        Ok(dict)
    }

    #[pyfunction]
    #[pyo3(signature = (pact_json, row_source = "pact".to_string()))]
    fn pact_tool_rows_from_json(pact_json: String, row_source: String) -> PyResult<String> {
        lens_projection_from_pact::tool_rows_from_json_str(&pact_json, &row_source)
            .map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    #[pyfunction]
    #[pyo3(signature = (path, row_source = "pact".to_string()))]
    fn pact_tool_rows_from_file(path: String, row_source: String) -> PyResult<String> {
        lens_projection_from_pact::tool_rows_from_file(&path, &row_source)
            .map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    #[pyfunction]
    #[pyo3(signature = (pact_json, session_id = None, row_source = "pact".to_string()))]
    fn lens_ui_projection_from_json(
        pact_json: String,
        session_id: Option<String>,
        row_source: String,
    ) -> PyResult<String> {
        lens_projection_from_pact::projection_from_json_str(
            &pact_json,
            session_id.as_deref(),
            &row_source,
        )
        .map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    #[pyfunction]
    #[pyo3(signature = (
        pact_json,
        session_id = None,
        anchor_row_id = None,
        anchor_seq = None,
        direction = "before".to_string(),
        limit = 80,
        row_source = "pact".to_string(),
    ))]
    fn lens_ui_projection_window_from_json(
        pact_json: String,
        session_id: Option<String>,
        anchor_row_id: Option<String>,
        anchor_seq: Option<u64>,
        direction: String,
        limit: usize,
        row_source: String,
    ) -> PyResult<String> {
        lens_projection_from_pact::projection_window_from_json_str(
            &pact_json,
            session_id.as_deref(),
            anchor_row_id.as_deref(),
            anchor_seq,
            &direction,
            limit,
            &row_source,
        )
        .map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    #[pyfunction]
    #[pyo3(signature = (path, session_id = None, row_source = "pact".to_string()))]
    fn lens_ui_projection_from_file(
        path: String,
        session_id: Option<String>,
        row_source: String,
    ) -> PyResult<String> {
        lens_projection_from_pact::projection_from_file(&path, session_id.as_deref(), &row_source)
            .map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    #[pyfunction]
    #[pyo3(signature = (
        path,
        session_id = None,
        anchor_row_id = None,
        anchor_seq = None,
        direction = "before".to_string(),
        limit = 80,
        row_source = "pact".to_string(),
    ))]
    fn lens_ui_projection_window_from_file(
        path: String,
        session_id: Option<String>,
        anchor_row_id: Option<String>,
        anchor_seq: Option<u64>,
        direction: String,
        limit: usize,
        row_source: String,
    ) -> PyResult<String> {
        lens_projection_from_pact::projection_window_from_file(
            &path,
            session_id.as_deref(),
            anchor_row_id.as_deref(),
            anchor_seq,
            &direction,
            limit,
            &row_source,
        )
        .map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }

    #[pyfunction]
    #[pyo3(signature = (
        path,
        session_id = None,
        mode = "current_surface".to_string(),
        branch_id = None,
        revision = None,
        anchor_row_id = None,
        anchor_seq = None,
        direction = "before".to_string(),
        limit = 80,
    ))]
    fn pact_stream_from_file(
        path: String,
        session_id: Option<String>,
        mode: String,
        branch_id: Option<String>,
        revision: Option<u64>,
        anchor_row_id: Option<String>,
        anchor_seq: Option<u64>,
        direction: String,
        limit: usize,
    ) -> PyResult<String> {
        lens_projection_from_pact::pact_stream_from_file(
            &path,
            session_id.as_deref(),
            &mode,
            branch_id.as_deref(),
            revision,
            anchor_row_id.as_deref(),
            anchor_seq,
            &direction,
            limit,
        )
        .map_err(pyo3::exceptions::PyRuntimeError::new_err)
    }
}
