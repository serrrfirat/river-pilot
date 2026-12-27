//! What setting a cloud machine up asks before River Pilot starts there:
//! whether protected threads can run (`crates/machines/src/setup.rs`).
#![cfg(target_os = "linux")]
#![allow(
    clippy::disallowed_methods,
    reason = "tests start the programs they test directly"
)]

use std::process::Command;

#[test]
fn the_daemon_says_whether_a_sandbox_starts() {
    let output = Command::new(env!("CARGO_BIN_EXE_river-pilot-daemon"))
        .args([
            river_pilot_harness::sandbox::FLAG,
            river_pilot_harness::sandbox::CHECK,
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}
