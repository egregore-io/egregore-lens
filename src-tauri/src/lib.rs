// Egregore Lens — Rust → Python extension module.
//
// Compiled as cdylib, exposed to Python as `lens.ext_mod` via the
// `[project.entry-points.pytauri] ext_mod = "lens.ext_mod"` line in
// src-tauri/pyproject.toml. Python supplies the invoke_handler from the
// `Commands` registry; Rust just hands over the base Builder.

use pyo3::prelude::*;

pub fn tauri_generate_context() -> tauri::Context {
    tauri::generate_context!()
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
}
