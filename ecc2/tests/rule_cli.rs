use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

const EXAMPLE: &str = include_str!("../examples/rules.json");
const GOLDEN: &[u8] = include_bytes!("fixtures/rules.ir.json");
const HASH: &str = "1fde2ba1cbe4975419be9faebc83911d10590764ecd6ff7fa6629c432cb1b36a";

struct Workspace(PathBuf);

impl Workspace {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("ecc-rules-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("ecc2.toml"), "invalid = [").unwrap();
        fs::write(dir.join("rules.json"), EXAMPLE).unwrap();
        Self(dir)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_ecc-tui"))
            .args(args)
            .current_dir(&self.0)
            .env("HOME", &self.0)
            .env("USERPROFILE", &self.0)
            .env("XDG_CONFIG_HOME", &self.0)
            .env("XDG_DATA_HOME", &self.0)
            .env("RUST_LOG", "trace")
            .output()
            .unwrap()
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn compile_is_offline_and_hashes_exact_stdout_across_processes() {
    for _ in 0..2 {
        let dir = Workspace::new();
        let result = dir.run(&["compile-rules", "rules.json"]);
        assert!(result.status.success(), "{result:?}");
        assert_eq!(result.stdout, GOLDEN);
        assert_eq!(result.stderr, format!("sha256:{HASH}\n").as_bytes());
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 2);
    }
}

#[test]
fn verify_recompiles_and_rejects_a_changed_rule_without_output() {
    let dir = Workspace::new();
    let args = ["verify-rules", "rules.json", "--expect-sha256", HASH];
    let result = dir.run(&args);
    assert!(result.status.success(), "{result:?}");
    assert_eq!(result.stdout, format!("{HASH}\n").as_bytes());
    assert!(result.stderr.is_empty());
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 2);

    fs::write(
        dir.0.join("rules.json"),
        EXAMPLE.replace(": 80 }", ": 81 }"),
    )
    .unwrap();
    let changed = dir.run(&args);
    assert!(!changed.status.success());
    assert!(changed.stdout.is_empty());
    assert!(String::from_utf8_lossy(&changed.stderr).contains("hash_mismatch"));
}

#[test]
fn invalid_rules_fail_both_commands_with_no_partial_artifact() {
    let dir = Workspace::new();
    fs::write(
        dir.0.join("rules.json"),
        EXAMPLE.replace(": 80 }", ": 101 }"),
    )
    .unwrap();
    for command in ["compile-rules", "verify-rules"] {
        let result = dir.run(&[command, "rules.json"]);
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        assert!(String::from_utf8_lossy(&result.stderr).contains("invalid_coverage"));
    }
}

mod generated {
    include!("fixtures/rules.ir.rs");
}

#[test]
fn rust_artifact_and_verification_agree_on_format_specific_hash() {
    const RUST_HASH: &str = "7899ee733449f2ba927bb95f9759d537129be11792c1a8c40cc29ab8fe30dc48";

    let dir = Workspace::new();
    let artifact = dir.run(&["compile-rules", "rules.json", "--format", "rust"]);
    assert!(artifact.status.success(), "{artifact:?}");
    assert_eq!(artifact.stdout, include_bytes!("fixtures/rules.ir.rs"));
    let policy = ecc_tui::rules::compile(EXAMPLE.as_bytes()).unwrap();
    assert_eq!(generated::IR_VERSION, ecc_tui::rules::IR_VERSION);
    assert_eq!(generated::invariants(), policy.invariants());
    assert_eq!(artifact.stderr, format!("sha256:{RUST_HASH}\n").as_bytes());
    let verified = dir.run(&["verify-rules", "rules.json", "--format", "rust"]);
    assert!(verified.status.success(), "{verified:?}");
    assert_eq!(verified.stdout, format!("{RUST_HASH}\n").as_bytes());
    assert!(verified.stderr.is_empty());
}

#[test]
fn verify_rejects_malformed_digest_and_compile_requires_bounded_regular_file() {
    let dir = Workspace::new();
    for hash in ["xyz", &"g".repeat(64)] {
        let malformed = dir.run(&["verify-rules", "rules.json", "--expect-sha256", hash]);
        assert!(!malformed.status.success());
        assert!(malformed.stdout.is_empty());
        assert!(String::from_utf8_lossy(&malformed.stderr).contains("invalid_hash"));
    }
    fs::write(dir.0.join("big.json"), vec![b' '; 1024 * 1024 + 1]).unwrap();
    for path in ["big.json", ".", "missing.json"] {
        let result = dir.run(&["compile-rules", path]);
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        assert!(!result.stderr.is_empty());
    }
}

#[test]
fn diagnostics_escape_control_characters_in_missing_filenames() {
    let dir = Workspace::new();
    let result = dir.run(&["compile-rules", "missing\nsecond-line.json"]);
    assert!(!result.status.success());
    assert!(result.stdout.is_empty());
    let error = String::from_utf8(result.stderr).unwrap();
    assert!(!error.contains("\nsecond-line"), "{error:?}");
    assert!(error.contains(r"missing\nsecond-line.json"), "{error:?}");
}
