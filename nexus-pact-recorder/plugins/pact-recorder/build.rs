// SPDX-License-Identifier: MIT
use std::path::PathBuf;
use std::process::Command;

fn git_output(dir: &str, args: &[&str]) -> Option<String> {
    Command::new("git")
        .args(["-C", dir])
        .args(args)
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

fn emit_rerun_if_exists(path: &str) {
    if std::path::Path::new(path).exists() {
        println!("cargo:rerun-if-changed={path}");
    }
}

fn main() {
    let pactree_dir = "../../../../pactree";

    // Watch linked crate inputs so editing any pactree source or manifest re-runs build.rs
    // and refreshes dirty status even when HEAD does not move.
    for rel in ["Cargo.toml", "Cargo.lock", "src", "build.rs"] {
        let p = PathBuf::from(pactree_dir).join(rel);
        if p.exists() {
            println!("cargo:rerun-if-changed={}", p.display());
        }
    }

    // Resolve git metadata paths (supports both normal repos and linked worktrees).
    if let Some(git_dir) = git_output(pactree_dir, &["rev-parse", "--absolute-git-dir"]) {
        for name in ["HEAD", "index", "packed-refs"] {
            emit_rerun_if_exists(&format!("{git_dir}/{name}"));
        }
        if let Some(sym) = git_output(pactree_dir, &["symbolic-ref", "-q", "HEAD"]) {
            emit_rerun_if_exists(&format!("{git_dir}/{sym}"));
        }
    }
    if let Some(common_dir) = git_output(pactree_dir, &["rev-parse", "--git-common-dir"]) {
        let common_path = if std::path::Path::new(&common_dir).is_absolute() {
            PathBuf::from(common_dir)
        } else {
            PathBuf::from(pactree_dir).join(common_dir)
        };
        for name in ["packed-refs", "refs/heads"] {
            let p = common_path.join(name);
            if p.exists() {
                println!("cargo:rerun-if-changed={}", p.display());
            }
        }
        if let Some(sym) = git_output(pactree_dir, &["symbolic-ref", "-q", "HEAD"]) {
            let p = common_path.join(sym);
            if p.exists() {
                println!("cargo:rerun-if-changed={}", p.display());
            }
        }
    }

    let commit = git_output(pactree_dir, &["rev-parse", "HEAD"]).unwrap_or_else(|| "unknown".into());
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
