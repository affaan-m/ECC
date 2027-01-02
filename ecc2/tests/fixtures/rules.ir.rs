use ecc_tui::rules as ir;

pub const IR_VERSION: u8 = 1;

pub fn invariants() -> Vec<ir::PolicyInvariant> {
    vec![
        ir::PolicyInvariant {
            id: "common.style.file-lines".into(),
            source: "rules/common/coding-style.md".into(),
            severity: ir::Severity::Warning,
            predicate: ir::Predicate::FileLinesAtMost { lines: 800 },
        },
        ir::PolicyInvariant {
            id: "common.testing.coverage".into(),
            source: "rules/common/testing.md".into(),
            severity: ir::Severity::Error,
            predicate: ir::Predicate::CoverageAtLeast { percent: 80 },
        },
        ir::PolicyInvariant {
            id: "common.testing.types".into(),
            source: "rules/common/testing.md".into(),
            severity: ir::Severity::Error,
            predicate: ir::Predicate::TestsInclude {
                kinds: [
                    ir::TestKind::Unit,
                    ir::TestKind::Integration,
                    ir::TestKind::E2e,
                ]
                .into(),
            },
        },
    ]
}
