//! Compile an explicit JSON rule bundle without reading Markdown, config or session state.
//! Source references are provenance labels only. No file or network access occurs here.

mod compiler;
mod emit;
mod schema;
mod trace;

#[cfg(test)]
mod tests;

use serde::Serialize;
use std::collections::BTreeSet;

pub use compiler::compile;
pub use schema::{Diagnostic, MAX_SPEC_BYTES};
pub use trace::{Evidence, Observation, ViolationTrace};

pub const IR_VERSION: u8 = 1;

/// Only the compiler constructs a policy. Its invariants are unique and sorted by ID.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CompiledPolicy {
    ir_version: u8,
    invariants: Vec<PolicyInvariant>,
}

impl CompiledPolicy {
    pub fn invariants(&self) -> &[PolicyInvariant] {
        &self.invariants
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PolicyInvariant {
    pub id: String,
    pub source: String,
    pub severity: Severity,
    pub predicate: Predicate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Warning,
    Error,
}

/// Declaration order is the canonical v1 order for sets of tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TestKind {
    Unit,
    Integration,
    E2e,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Predicate {
    CoverageAtLeast { percent: u8 },
    FileLinesAtMost { lines: u32 },
    TestsInclude { kinds: BTreeSet<TestKind> },
}
