# Session handoff conformance

Run `node examples/session-handoff/conformance.cjs` from an ECC checkout with its runtime dependencies installed. The example starts the real Stop writer and SessionStart bootstrap in a temporary home. It neither calls a model nor loads a user's session files.

Each case declares three facts before the transcript is generated. The JSON lists which facts survived in the original saved file and which the hook emitted. The two sets can differ even when every process exits successfully. A failed expectation exits nonzero. The report omits raw session text. `hostRequest` stays null because this example observes only the hooks.

The seven controls cover normal startup, the ten-message save window, a task that fits exactly at 200 characters, a task one character too long, the startup character budget, resume, and disabled context. Expected omissions document the current policy. The example also checks the history guard, truncation notice and exclusion of tool results. It does not evaluate whether a prior instruction is still relevant or authorize replay of a prior task.
