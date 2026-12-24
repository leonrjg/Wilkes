//! What every build of the workspace passes through here for: switching on the
//! git hook that holds `target/` to its size limit, and compiling the
//! Objective-C side of the Vision recognizer.

use std::path::Path;
use std::process::Command;

fn main() {
    enable_git_hooks();
    compile_vision_shim();
}

/// Points this clone's git at the checked-in hooks.
///
/// `.githooks/post-commit` is what holds `target/` under its limit, and git
/// does not let a repository switch its own hooks on: each clone has to be
/// told. It is told here because a build is the one thing every clone with a
/// `target/` to limit has done — whoever ran it, on whichever machine and with
/// whatever command. Once the setting is in place nothing is written.
fn enable_git_hooks() {
    const HOOKS: &str = ".githooks";

    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR").expect("Cargo sets CARGO_MANIFEST_DIR");
    let root = Path::new(&manifest_dir).join("../..");
    // Not a clone — a container build, a source archive — so no commits and
    // nothing for a hook to run on.
    if !root.join(".git").exists() || !root.join(HOOKS).is_dir() {
        return;
    }

    let git = |args: &[&str]| Command::new("git").arg("-C").arg(&root).args(args).output();

    // Exits non-zero with nothing on stdout when the setting is absent, which
    // reads here as "not ours yet" — the same as any other value.
    let current = match git(&["config", "--get", "core.hooksPath"]) {
        Ok(output) => String::from_utf8_lossy(&output.stdout).trim().to_string(),
        Err(error) => {
            println!(
                "cargo:warning=could not run git to read core.hooksPath, so the target/ size limit may be off: {error}"
            );
            return;
        }
    };
    if current == HOOKS {
        return;
    }

    match git(&["config", "core.hooksPath", HOOKS]) {
        Ok(output) if output.status.success() => println!(
            "cargo:warning=switched on this clone's git hooks (core.hooksPath = {HOOKS}): a commit now holds target/ to its size limit"
        ),
        Ok(output) => println!(
            "cargo:warning=git would not set core.hooksPath ({}), so the target/ size limit is off: {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ),
        Err(error) => println!(
            "cargo:warning=could not run git to set core.hooksPath, so the target/ size limit is off: {error}"
        ),
    }
}

/// Compiles the Objective-C side of the Vision recognizer.
///
/// Only when `recognize-vision` is on *and* the target is macOS. The feature is
/// not itself gated on the platform — Cargo features are additive across a
/// workspace and a feature that fails to build off-Darwin would make a
/// `--all-features` check on any other platform a lie — so the platform test
/// lives here, where the answer is known.
fn compile_vision_shim() {
    println!("cargo:rerun-if-changed=src/extract/image/vision_shim.m");

    let wanted = std::env::var_os("CARGO_FEATURE_RECOGNIZE_VISION").is_some();
    let macos = std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos");
    if !wanted || !macos {
        return;
    }

    cc::Build::new()
        .file("src/extract/image/vision_shim.m")
        .flag("-fobjc-arc")
        .flag("-fmodules")
        .compile("wilkes_vision_shim");

    for framework in ["Foundation", "CoreGraphics", "Vision"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
