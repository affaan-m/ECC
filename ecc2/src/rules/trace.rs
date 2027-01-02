use super::{CompiledPolicy, Diagnostic, PolicyInvariant, Predicate, TestKind};
use serde::Serialize;
use std::collections::BTreeSet;

/// A caller-supplied snapshot. The compiler does not run tests or inspect files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evidence {
    pub coverage_percent: u8,
    pub file_lines: u32,
    pub passed_tests: BTreeSet<TestKind>,
}

/// Keep the expectation, source and severity with the observed counterexample.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ViolationTrace<'a> {
    pub invariant: &'a PolicyInvariant,
    pub observed: Observation<'a>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Observation<'a> {
    CoveragePercent(u8),
    FileLines(u32),
    PassedTests(&'a BTreeSet<TestKind>),
}

impl Predicate {
    fn counterexample<'a>(&self, evidence: &'a Evidence) -> Option<Observation<'a>> {
        match self {
            Self::CoverageAtLeast { percent } => (evidence.coverage_percent < *percent)
                .then_some(Observation::CoveragePercent(evidence.coverage_percent)),
            Self::FileLinesAtMost { lines } => (evidence.file_lines > *lines)
                .then_some(Observation::FileLines(evidence.file_lines)),
            Self::TestsInclude { kinds } => (!kinds.is_subset(&evidence.passed_tests))
                .then_some(Observation::PassedTests(&evidence.passed_tests)),
        }
    }
}

impl CompiledPolicy {
    /// Return violations in canonical rule order, including warnings.
    pub fn violations<'a>(
        &'a self,
        evidence: &'a Evidence,
    ) -> Result<Vec<ViolationTrace<'a>>, Diagnostic> {
        if evidence.coverage_percent > 100 {
            return Err(Diagnostic::InvalidObservation);
        }
        Ok(self
            .invariants
            .iter()
            .filter_map(|invariant| {
                Some(ViolationTrace {
                    invariant,
                    observed: invariant.predicate.counterexample(evidence)?,
                })
            })
            .collect())
    }
}
