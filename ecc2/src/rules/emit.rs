use super::{CompiledPolicy, PolicyInvariant, Predicate, Severity, TestKind};

impl CompiledPolicy {
    /// The v1 wire format is compact UTF-8 in struct field order with a final LF.
    /// Sorted rules and test sets keep it independent of input order.
    pub fn canonical_json(&self) -> Result<Vec<u8>, serde_json::Error> {
        let mut bytes = serde_json::to_vec(self)?;
        bytes.push(b'\n');
        Ok(bytes)
    }

    /// Emit a Rust module using the public IR types, without parsing at runtime.
    pub fn rust_source(&self) -> String {
        let rules: String = self.invariants.iter().map(rust_invariant).collect();
        format!(
            "use ecc_tui::rules as ir;\n\n\
             pub const IR_VERSION: u8 = {};\n\n\
             pub fn invariants() -> Vec<ir::PolicyInvariant> {{\n    vec![\n{rules}    ]\n}}\n",
            self.ir_version
        )
    }
}

fn rust_invariant(rule: &PolicyInvariant) -> String {
    let id = rule.id.escape_default();
    let source = rule.source.escape_default();
    let severity = match rule.severity {
        Severity::Warning => "Warning",
        Severity::Error => "Error",
    };
    let predicate = match &rule.predicate {
        Predicate::CoverageAtLeast { percent } => {
            format!("CoverageAtLeast {{ percent: {percent} }}")
        }
        Predicate::FileLinesAtMost { lines } => format!("FileLinesAtMost {{ lines: {lines} }}"),
        Predicate::TestsInclude { kinds } => {
            let variants = kinds
                .iter()
                .map(|kind| match kind {
                    TestKind::Unit => "ir::TestKind::Unit",
                    TestKind::Integration => "ir::TestKind::Integration",
                    TestKind::E2e => "ir::TestKind::E2e",
                })
                .collect::<Vec<_>>()
                .join(",\n                    ");
            format!(
                "TestsInclude {{
                kinds: [
                    {variants},
                ]
                .into(),
            }}"
            )
        }
    };
    format!(
        r#"        ir::PolicyInvariant {{
            id: "{id}".into(),
            source: "{source}".into(),
            severity: ir::Severity::{severity},
            predicate: ir::Predicate::{predicate},
        }},
"#
    )
}
