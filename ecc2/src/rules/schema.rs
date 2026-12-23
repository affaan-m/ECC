use serde::de::{value::MapAccessDeserializer, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use std::{fmt, marker::PhantomData};
use thiserror::Error;

pub const MAX_SPEC_BYTES: usize = 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Bundle {
    pub schema_version: u32,
    pub rules: Vec<Object<RuleSpec>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RuleSpec {
    pub id: String,
    pub source: String,
    pub severity: String,
    pub require: Requirement,
}

// Externally tagged: each requirement must contain exactly one operator.
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Requirement {
    MinCoveragePercent(u64),
    MaxFileLines(u64),
    RequiredTests(Vec<String>),
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum Diagnostic {
    #[error("spec_too_large: rule spec exceeds {MAX_SPEC_BYTES} bytes")]
    TooLarge,
    #[error("invalid_json: {detail}")]
    InvalidJson {
        line: usize,
        column: usize,
        detail: String,
    },
    #[error("invalid_schema: {detail}")]
    InvalidSchema {
        line: usize,
        column: usize,
        detail: String,
    },
    #[error("unsupported_version: expected schema_version 1, got {0}")]
    UnsupportedVersion(u32),
    #[error("empty_rules: expected at least one rule")]
    EmptyRules,
    #[error("invalid_id: rules[{index}].id must be a lowercase identifier of at most 96 bytes")]
    InvalidId { index: usize },
    #[error("duplicate_id: rule {id} appears more than once")]
    DuplicateId { id: String },
    #[error("invalid_source: rules[{index}].source must have the form rules/<layer>/<name>.md")]
    InvalidSource { index: usize },
    #[error("invalid_severity: rules[{index}].severity must be warning or error")]
    InvalidSeverity { index: usize },
    #[error("invalid_coverage: rules[{index}].require.min_coverage_percent must be 1..=100")]
    InvalidCoverage { index: usize },
    #[error("invalid_line_limit: rules[{index}].require.max_file_lines must be 1..=4294967295")]
    InvalidLineLimit { index: usize },
    #[error("empty_test_kinds: rules[{index}].require.required_tests must not be empty")]
    EmptyTestKinds { index: usize },
    #[error(
        "unknown_test_kind: rules[{index}].require.required_tests expects unit, integration or e2e"
    )]
    UnknownTestKind { index: usize },
    #[error("duplicate_test_kind: rules[{index}].require.required_tests must be unique")]
    DuplicateTestKind { index: usize },
    #[error("invalid_observation: coverage_percent must be 0..=100")]
    InvalidObservation,
}

pub(super) fn parse(bytes: &[u8]) -> Result<Bundle, Diagnostic> {
    if bytes.len() > MAX_SPEC_BYTES {
        return Err(Diagnostic::TooLarge);
    }
    let Object(bundle) = serde_json::from_slice(bytes).map_err(|error| {
        let line = error.line();
        let column = error.column();
        // Serde errors can quote arbitrary input. Bound and escape terminal output.
        let detail = error
            .to_string()
            .chars()
            .flat_map(char::escape_default)
            .take(256)
            .collect();
        if error.is_data() {
            Diagnostic::InvalidSchema {
                line,
                column,
                detail,
            }
        } else {
            Diagnostic::InvalidJson {
                line,
                column,
                detail,
            }
        }
    })?;
    Ok(bundle)
}

// Derived structs also accept positional arrays. Require JSON objects, forwarding
// the original map to Serde so duplicate fields cannot disappear into a Value.
pub(super) struct Object<T>(pub T);

struct OnlyMap<T>(PhantomData<T>);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_map(OnlyMap(PhantomData))
    }
}

impl<'de, T: Deserialize<'de>> Visitor<'de> for OnlyMap<T> {
    type Value = Object<T>;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("a JSON object")
    }

    fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
        T::deserialize(MapAccessDeserializer::new(map)).map(Object)
    }
}
