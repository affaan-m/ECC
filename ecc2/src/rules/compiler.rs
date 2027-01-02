use super::schema::{parse, Object, Requirement, RuleSpec};
use super::{
    CompiledPolicy, Diagnostic, PolicyInvariant, Predicate, Severity, TestKind, IR_VERSION,
};
use std::collections::BTreeSet;

/// Parse and validate the whole bundle before exposing any IR.
pub fn compile(bytes: &[u8]) -> Result<CompiledPolicy, Diagnostic> {
    let bundle = parse(bytes)?;
    if bundle.schema_version != 1 {
        return Err(Diagnostic::UnsupportedVersion(bundle.schema_version));
    }
    if bundle.rules.is_empty() {
        return Err(Diagnostic::EmptyRules);
    }
    let mut invariants = bundle
        .rules
        .into_iter()
        .enumerate()
        .map(|(index, Object(rule))| lower(rule, index))
        .collect::<Result<Vec<_>, _>>()?;
    invariants.sort_unstable_by(|a, b| a.id.cmp(&b.id));
    if let Some(pair) = invariants.windows(2).find(|pair| pair[0].id == pair[1].id) {
        return Err(Diagnostic::DuplicateId {
            id: pair[0].id.clone(),
        });
    }
    Ok(CompiledPolicy {
        ir_version: IR_VERSION,
        invariants,
    })
}

fn lower(rule: RuleSpec, index: usize) -> Result<PolicyInvariant, Diagnostic> {
    if rule.id.len() > 96
        || !rule.id.starts_with(|c: char| c.is_ascii_lowercase())
        || !rule.id.split('.').all(valid_slug)
    {
        return Err(Diagnostic::InvalidId { index });
    }
    if !valid_source(&rule.source) {
        return Err(Diagnostic::InvalidSource { index });
    }
    let severity = match rule.severity.as_str() {
        "warning" => Severity::Warning,
        "error" => Severity::Error,
        _ => return Err(Diagnostic::InvalidSeverity { index }),
    };
    Ok(PolicyInvariant {
        id: rule.id,
        source: rule.source,
        severity,
        predicate: lower_requirement(rule.require, index)?,
    })
}

fn valid_slug(value: &str) -> bool {
    value.split('-').all(|part| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    })
}

fn valid_source(source: &str) -> bool {
    source.len() <= 256
        && source
            .strip_prefix("rules/")
            .and_then(|path| path.strip_suffix(".md"))
            .and_then(|path| path.split_once('/'))
            .is_some_and(|(layer, name)| valid_slug(layer) && valid_slug(name))
}

fn lower_requirement(require: Requirement, index: usize) -> Result<Predicate, Diagnostic> {
    match require {
        Requirement::MinCoveragePercent(percent) => {
            if !(1..=100).contains(&percent) {
                return Err(Diagnostic::InvalidCoverage { index });
            }
            Ok(Predicate::CoverageAtLeast {
                percent: percent as u8,
            })
        }
        Requirement::MaxFileLines(lines) => {
            let lines = u32::try_from(lines)
                .ok()
                .filter(|&n| n > 0)
                .ok_or(Diagnostic::InvalidLineLimit { index })?;
            Ok(Predicate::FileLinesAtMost { lines })
        }
        Requirement::RequiredTests(names) => {
            if names.is_empty() {
                return Err(Diagnostic::EmptyTestKinds { index });
            }
            let mut kinds = BTreeSet::new();
            for name in names {
                let kind = match name.as_str() {
                    "unit" => TestKind::Unit,
                    "integration" => TestKind::Integration,
                    "e2e" => TestKind::E2e,
                    _ => return Err(Diagnostic::UnknownTestKind { index }),
                };
                if !kinds.insert(kind) {
                    return Err(Diagnostic::DuplicateTestKind { index });
                }
            }
            Ok(Predicate::TestsInclude { kinds })
        }
    }
}
