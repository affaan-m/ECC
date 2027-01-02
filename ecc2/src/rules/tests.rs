use super::*;
use serde_json::{json, Value};

const EXAMPLE: &str = include_str!("../../examples/rules.json");
const GOLDEN: &[u8] = include_bytes!("../../tests/fixtures/rules.ir.json");

fn example() -> Value {
    serde_json::from_str(EXAMPLE).unwrap()
}

fn compile_value(bundle: &Value) -> Result<CompiledPolicy, Diagnostic> {
    compile(&serde_json::to_vec(bundle).unwrap())
}

fn with_field(key: &str, value: Value) -> Result<CompiledPolicy, Diagnostic> {
    let mut bundle = example();
    bundle["rules"][0][key] = value;
    compile_value(&bundle)
}

#[test]
fn lowers_to_typed_ir_and_exact_golden_bytes() {
    let policy = compile(EXAMPLE.as_bytes()).unwrap();
    assert_eq!(policy.canonical_json().unwrap(), GOLDEN);
    assert_eq!(policy.invariants().len(), 3);
    assert_eq!(policy.invariants()[0].severity, Severity::Warning);
    assert_eq!(
        policy.invariants()[1].predicate,
        Predicate::CoverageAtLeast { percent: 80 }
    );
    assert_eq!(
        policy.invariants()[2].predicate,
        Predicate::TestsInclude {
            kinds: [TestKind::Unit, TestKind::Integration, TestKind::E2e].into()
        }
    );
}

const PERMUTATIONS: [[usize; 3]; 6] = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
];

#[test]
fn all_rule_and_test_permutations_compile_to_identical_bytes() {
    let golden = compile(EXAMPLE.as_bytes()).unwrap();
    let original = example();
    for order in PERMUTATIONS {
        for tests in PERMUTATIONS {
            let mut rules = original["rules"].clone();
            let kinds = &original["rules"][0]["require"]["required_tests"];
            rules[0]["require"]["required_tests"] = json!(tests.map(|i| &kinds[i]));
            let ordered = json!({"rules": order.map(|i| &rules[i]), "schema_version": 1});
            let compiled = compile_value(&ordered).unwrap();
            assert_eq!(compiled, golden);
            assert_eq!(compiled.canonical_json().unwrap(), GOLDEN);
            assert_eq!(compiled.rust_source(), golden.rust_source());
        }
    }
}

#[test]
fn changing_any_semantic_field_changes_both_artifacts() {
    let baseline = compile(EXAMPLE.as_bytes()).unwrap();
    for (field, value) in [
        ("id", json!("other.testing.types")),
        ("source", json!("rules/rust/testing.md")),
        ("severity", json!("warning")),
        ("require", json!({"required_tests": ["unit"]})),
    ] {
        let changed = with_field(field, value).unwrap();
        assert_ne!(changed.canonical_json().unwrap(), GOLDEN);
        assert_ne!(changed.rust_source(), baseline.rust_source());
    }
}

#[test]
fn rejects_ambiguous_or_malformed_json_before_lowering() {
    for invalid in [
        String::from("[1,[]]"),
        String::from(
            r#"{"schema_version":1,"rules":[["id","rules/rust/testing.md","error",{"max_file_lines":1}]]}"#,
        ),
        EXAMPLE.replace(
            "\"schema_version\": 1",
            r#""schema_version":1,"schema_\u0076ersion":1"#,
        ),
        EXAMPLE.replace("\"id\":", r#""id":"other","id":"#),
        EXAMPLE.replace("\"severity\":", r#""severitY":"error","severity":"#),
        EXAMPLE.replace("\"severity\": \"error\"", r#""severity":{"error":null}"#),
        EXAMPLE.replace(
            "\"min_coverage_percent\": 80",
            r#""min_coverage_percent":55,"min_coverage_percent":80"#,
        ),
        EXAMPLE.replace("min_coverage_percent", "unchecked"),
        EXAMPLE.replace(": 80 }", ": 80, \"extra\": 1 }"),
        EXAMPLE.replace(": 80 }", ": 80.5 }"),
        EXAMPLE.replace(": 80 }", ": 8e1 }"),
        EXAMPLE.replace(": 80 }", ": -1 }"),
        EXAMPLE.replace(": 80 }", ": null }"),
        EXAMPLE.replace(": 80 }", ": \"80\" }"),
        EXAMPLE.replace("\"unit\"", "{\"unit\":null}"),
        format!("{EXAMPLE} true"),
    ] {
        assert!(
            matches!(
                compile(invalid.as_bytes()),
                Err(Diagnostic::InvalidSchema { .. } | Diagnostic::InvalidJson { .. })
            ),
            "{invalid}"
        );
    }
    assert!(matches!(
        compile(b"{"),
        Err(Diagnostic::InvalidJson { line: 1, .. })
    ));
    assert!(matches!(
        compile(b"{}"),
        Err(Diagnostic::InvalidSchema { line: 1, .. })
    ));
}

#[test]
fn schema_diagnostics_are_repeatable_bounded_and_single_line() {
    let key = format!("unknown\n\u{1b}{}", "x".repeat(1024));
    let input = serde_json::to_vec(&json!({key: true})).unwrap();
    let first = compile(&input).unwrap_err();
    assert_eq!(first, compile(&input).unwrap_err());
    let Diagnostic::InvalidSchema {
        line,
        column,
        detail,
    } = first
    else {
        panic!("expected a schema diagnostic");
    };
    assert_eq!(line, 1);
    assert!(column > 0);
    assert!(detail.len() <= 256);
    assert!(!detail.chars().any(char::is_control));
}

#[test]
fn validates_bundle_version_size_and_uniqueness() {
    let mut input = EXAMPLE.as_bytes().to_vec();
    input.resize(MAX_SPEC_BYTES, b' ');
    assert!(compile(&input).is_ok());
    input.push(b' ');
    assert!(matches!(compile(&input), Err(Diagnostic::TooLarge)));
    assert!(matches!(
        compile_value(&json!({"schema_version": 2, "rules": []})),
        Err(Diagnostic::UnsupportedVersion(2))
    ));
    assert!(matches!(
        compile_value(&json!({"schema_version": 1, "rules": []})),
        Err(Diagnostic::EmptyRules)
    ));
    assert!(matches!(
        with_field("id", json!("common.testing.coverage")),
        Err(Diagnostic::DuplicateId { .. })
    ));
}

#[test]
fn validates_ids_and_portable_source_references() {
    for id in [
        "",
        " test",
        "UPPER",
        "a/b",
        "a..b",
        "-a",
        "a.",
        "x\n",
        "a\"b",
        &"a".repeat(97),
    ] {
        assert!(
            matches!(
                with_field("id", json!(id)),
                Err(Diagnostic::InvalidId { index: 0 })
            ),
            "{id:?}"
        );
    }
    assert!(with_field("id", json!("a".repeat(96))).is_ok());
    for source in [
        "rules/../testing.md",
        "/rules/common/testing.md",
        "rules//testing.md",
        "rules/rust/testing.rs",
        "rules\\rust\\testing.md",
        "rules/rust/file.md\n",
        "rules/.md",
    ] {
        assert!(
            matches!(
                with_field("source", json!(source)),
                Err(Diagnostic::InvalidSource { index: 0 })
            ),
            "{source:?}"
        );
    }
    assert!(matches!(
        with_field("severity", json!("warn")),
        Err(Diagnostic::InvalidSeverity { index: 0 })
    ));
}

#[test]
fn integer_thresholds_are_checked_before_narrowing() {
    for percent in 0..=256 {
        let result = with_field("require", json!({"min_coverage_percent": percent}));
        if (1..=100).contains(&percent) {
            assert!(result.is_ok());
        } else {
            assert!(matches!(
                result,
                Err(Diagnostic::InvalidCoverage { index: 0 })
            ));
        }
    }
    for lines in [0, 1, u32::MAX as u64, u32::MAX as u64 + 1, u64::MAX] {
        let result = with_field("require", json!({"max_file_lines": lines}));
        if (1..=u32::MAX as u64).contains(&lines) {
            assert!(result.is_ok());
        } else {
            assert!(matches!(
                result,
                Err(Diagnostic::InvalidLineLimit { index: 0 })
            ));
        }
    }
}

#[test]
fn rejects_empty_unknown_and_duplicate_test_kinds() {
    let require = |tests| with_field("require", json!({"required_tests":tests}));
    assert!(matches!(
        require(json!([])),
        Err(Diagnostic::EmptyTestKinds { index: 0 })
    ));
    assert!(matches!(
        require(json!(["unknown"])),
        Err(Diagnostic::UnknownTestKind { index: 0 })
    ));
    assert!(matches!(
        require(json!(["unit", "unit"])),
        Err(Diagnostic::DuplicateTestKind { index: 0 })
    ));
}

#[test]
fn traces_carry_only_the_violated_predicate_and_relevant_observation() {
    let policy = compile(EXAMPLE.as_bytes()).unwrap();
    let evidence = Evidence {
        coverage_percent: 79,
        file_lines: 801,
        passed_tests: [TestKind::Unit].into(),
    };
    let traces = policy.violations(&evidence).unwrap();
    assert_eq!(traces.len(), 3);
    assert_eq!(traces[0].observed, Observation::FileLines(801));
    assert_eq!(traces[1].observed, Observation::CoveragePercent(79));
    assert_eq!(
        traces[2].observed,
        Observation::PassedTests(&evidence.passed_tests)
    );
    assert_eq!(
        serde_json::to_value(&traces[1]).unwrap(),
        json!({
            "invariant": {
                "id":"common.testing.coverage", "severity":"error", "source":"rules/common/testing.md",
                "predicate":{"op":"coverage_at_least","percent":80}
            },
            "observed":{"coverage_percent":79}
        })
    );
    assert!(matches!(
        policy.violations(&Evidence {
            coverage_percent: 101,
            ..evidence
        }),
        Err(Diagnostic::InvalidObservation)
    ));
}

#[test]
fn traces_match_the_threshold_and_set_model() {
    // A passing set must contain every required test. A missing test cannot be
    // compensated by higher coverage or a smaller file.
    let kinds = ["unit", "integration", "e2e"];
    let tests = [TestKind::Unit, TestKind::Integration, TestKind::E2e];
    for required in 1_u8..8 {
        let names: Vec<_> = (0..3)
            .filter(|i| required & (1 << i) != 0)
            .map(|i| kinds[i])
            .collect();
        let policy = with_field("require", json!({"required_tests":names})).unwrap();
        for passed in 0_u8..8 {
            for percent in [0, 79, 80, 81, 100] {
                for lines in [0, 799, 800, 801, u32::MAX] {
                    let evidence = Evidence {
                        coverage_percent: percent,
                        file_lines: lines,
                        passed_tests: (0..3)
                            .filter(|i| passed & (1 << i) != 0)
                            .map(|i| tests[i])
                            .collect(),
                    };
                    let traces = policy.violations(&evidence).unwrap();
                    let expected = [lines > 800, percent < 80, required & passed != required];
                    let violated: Vec<_> = policy
                        .invariants()
                        .iter()
                        .zip(expected)
                        .filter_map(|(rule, fails)| fails.then_some(rule))
                        .collect();
                    assert_eq!(
                        traces
                            .iter()
                            .map(|trace| trace.invariant)
                            .collect::<Vec<_>>(),
                        violated
                    );
                }
            }
        }
    }
}
