use crate::{harness_eval::sha256_hex, read_bounded_file};
use anyhow::{bail, Result};
use ecc_tui::rules::{compile, MAX_SPEC_BYTES};
use std::io::{self, Write};
use std::path::PathBuf;

#[derive(clap::Subcommand, Debug)]
pub(super) enum Command {
    /// Compile a JSON rule bundle to stdout and print its SHA-256 to stderr
    CompileRules(Input),
    /// Validate a rule bundle and print the compiled artifact's SHA-256
    VerifyRules {
        #[command(flatten)]
        input: Input,
        /// Fail if the compiled artifact differs from this 64-digit hex digest
        #[arg(long)]
        expect_sha256: Option<String>,
    },
}

#[derive(clap::Args, Debug)]
pub(super) struct Input {
    /// Path to a versioned JSON rule bundle (up to 1 MiB)
    spec: PathBuf,
    /// Artifact format to emit or verify
    #[arg(long, value_enum, default_value = "json")]
    format: Format,
}

#[derive(clap::ValueEnum, Clone, Debug)]
enum Format {
    Json,
    Rust,
}

impl Input {
    fn render(self) -> Result<Vec<u8>> {
        let bytes = read_bounded_file(&self.spec, MAX_SPEC_BYTES as u64, "rule spec")?;
        let policy = compile(&bytes)?;
        match self.format {
            Format::Json => Ok(policy.canonical_json()?),
            Format::Rust => Ok(policy.rust_source().into_bytes()),
        }
    }
}

impl Command {
    pub(super) fn run(self) -> Result<()> {
        match self {
            Self::CompileRules(input) => {
                let bytes = input.render()?;
                let mut stdout = io::stdout().lock();
                stdout.write_all(&bytes)?;
                stdout.flush()?;
                writeln!(io::stderr().lock(), "sha256:{}", sha256_hex(&bytes))?;
            }
            Self::VerifyRules {
                input,
                expect_sha256,
            } => {
                let digest = sha256_hex(&input.render()?);
                if let Some(expected) = expect_sha256 {
                    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
                        bail!("invalid_hash: expected 64 hexadecimal digits");
                    }
                    if !digest.eq_ignore_ascii_case(&expected) {
                        bail!("hash_mismatch: expected {expected}, compiled {digest}");
                    }
                }
                writeln!(io::stdout().lock(), "{digest}")?;
            }
        }
        Ok(())
    }
}
