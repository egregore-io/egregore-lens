// SPDX-License-Identifier: MIT
use std::process::Command;

fn main() {
    let pactree_dir = "../../../../pactree";
    println!("cargo:rerun-if-changed={pactree_dir}/.git/HEAD");
    println!("cargo:rerun-if-changed={pactree_dir}/.git/refs/heads");

    let commit = Command::new("git")
        .args(["-C", pactree_dir, "rev-parse", "HEAD"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string());

    let dirty = Command::new("git")
        .args(["-C", pactree_dir, "status", "--porcelain", "--untracked-files=no"])
        .output()
        .ok()
        .filter(|out| out.status.success())
        .is_some_and(|out| !out.stdout.is_empty());

    let value = if commit != "unknown" && dirty {
        format!("{commit}-dirty")
    } else {
        commit
    };
    println!("cargo:rustc-env=PACTREE_COMMIT={value}");
}
