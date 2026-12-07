# Cross-node steering safety model

STR-01 revision `1d5f61d3895240f7760a760b7360bd21cebabd60` supplies the lossy-channel, pair-incarnation and hub write-fence semantics. Its original EccSteer.tla has SHA-256 `f5a221fbd3d358dcf2a260071381140a82174d3098db5a2cd64ad8cc6c0498f2`. EccSteerNodes specializes the protocol to two machines, with one agent on one machine and two on the other. Both cross-machine pairs can be active simultaneously. One agent can hold for one pair and yield for the other.

The hub checks the complete ensemble of write-relevant pairs at the admission instant. Removing either epoch guard admits a saved request after re-registration or after a pair changes. Removing the fence permits the current yielder to write. The holder witness reaches successful admission in an active RA. A missed heartbeat revokes publication eligibility. A delayed heartbeat can restore reachability, after which a new registration and publication are still necessary. A hub restart invalidates every node while preserving monotonic incarnation identities.

Two finite projections check the request and delivery boundaries independently. The hub projection keeps one arbitrarily delayed request plus immediately delivered requests. Either may be delivered repeatedly. A buffered request can be lost or overtaken across multiple pair transitions or restarts. The receiver projection covers one target and pair stream, tracking its incarnation and greatest applied epoch. Its buffered advisory may arrive after a later one, after an identical one, or after re-registration. The independent hub fence protects the interval before a newer advisory reaches the receiver.

The bounds are two incarnations per machine and two epoch advances per pair. Epochs encode order, even when the implementation's global allocator leaves gaps. An unpublished node has no writable sessions. The hub model abstracts per-session working-set contents by nondeterministically selecting CLEAR, TA or either winner. A change opens a new epoch. The model checks snapshots at admission, without attempting to prove git writes outside that interface, transport authentication, numerical risk classification, timing, unbounded liveness, or crash durability of storage. The benchmark exercises the executable paths.

Run the checks from this directory with Java 11 or later and GNU-compatible timeout. The runner uses a single TLC worker, a 512 MiB heap and a 900-second limit per target. It verifies the STR-01 toolchain jar SHA-256 before use. Set TLA2TOOLS_JAR to reuse a local copy.

```sh
./run-tlc.sh receiver rx-no-node rx-no-pair no-node no-pair no-fence holder safety
```

See [the recorded results](evidence.txt) for state counts and counterexample action traces. The five ablations and the holder witness require TLC exit 12 with the named invariant violation. Passing safety checks require the model checker's successful completion.
