# Sign-off invariants

Every `signedOff: true` result must satisfy all thirteen rows. The [verifier](../../core/verify-record.js)
checks them independently of the live qualification decision. The [model suite](../../test/signoff-model.test.js)
checks generated actions against its own observations. The test named
`single-fact mutations fail their own invariants and real signatures replay offline`
exercises each row by its ID on a real signed record.

| ID | Invariant | Recorded facts | Verifier | Test |
| --- | --- | --- | --- | --- |
| I1 | A live, uninterrupted run converged with host approval. | Record version, status, round, host verdict and disk restore marker | `verifyRecord` | I1 restore |
| I2 | Every deciding and fresh approval received exactly the final files inline, with unchanged dispatch metadata, no removed paths and no workspace mutation. | Initial, dispatch and final snapshots including Git refs, per-round provider and model delivery rows, SHA-256 values and workspace events | `materialMatches` | I2 delivery hash and conflicting hashes regression |
| I3 | All deciding approvals and the fresh approval cover the final plan version and SHA-256. | Plan texts in order, versions, hashes and each dispatch binding | `planMatches` | I3 old version |
| I4 | Every initial reviewer and every objecting voice approved in the deciding round with valid structured JSON, complete coverage, no refusal or truncation, no blockers or needs and no circuit drop. | Original panel, floor, failures, reply kinds, rounds, normalized identities, transport errors, parsed reviews and checklist | `approval`, `verifyRecord` | I4 missing reviewer and invalid challenge |
| I5 | Every blocker, condition, risk and need remains accounted for with a final ruling or answer and none is deferred or conditional. | Parsed findings, ledger entries, risk promotion and duplicate links, answers and actions | `findings` | I5 deferral |
| I6 | Each required acknowledgement came after the ruling from the same provider and model on the current plan and uninterrupted material. | Raiser identities, ruling rounds, settled replies, acknowledgement IDs and bindings | `acknowledged` | I6 missing acknowledgement |
| I7 | Distinct known approving models meet the configured independence quorum. | Deciding provider and normalized model identities, quorum | `verifyRecord` | I7 raised quorum |
| I8 | Every panel approver supplied its own valid round-one frame except a fresh reviewer that joined after objecting and subsequently approved independently. | Frame replies, provider and model identities, rounds and fresh calls | `verifyRecord`, `validFrame` | I8 removed frame |
| I9 | A separate history-free fresh review approved the final version without findings, settlements or checklist gaps. | Fresh source, request history marker, structured reply and dispatch bindings | `approval`, `verifyRecord` | I9 history present |
| I10 | A signer authorized under the pinned policy signed this session’s exact request, decision, class, bar, exclusions, premises, paths, checks, initial material hash and lineage. | Initial snapshot, final paths, frame, request, session and lineage IDs, pinned and observed policies, signed scope payload and SSH signature | `verifyRecord`, `signed` | I10 changed bar |
| I11 | Each required check has a passing latest engine run or signed manual evidence bound to the final plan, material, Git tree and policy commit. | Check definitions, argv, nonce, export context, process result, pattern counts, post-run hashes, failure reason, evidence, bindings, payloads and signatures | `checkPassed`, `signed` | I11 wrong execution and attestation trees |
| I12 | The exact ordered claims are empty or an authorized signer accepted them for this session. | Premises, critical assumptions, quote match observations, claim texts, sources, reasons, digest and signed acceptance | `claims`, `signed` | I12 removed claim |
| I13 | The run registered in every visited lineage and imported and resolved open findings from other attempts on this decision. | Locked scans, registrations, sessions, finding IDs, origins, sources, identities, texts and dispositions | `lineage`, `findings`, `acknowledged` | I13 missing registration |

All panel members acknowledge blockers and noted risks. Only the raiser must
acknowledge a duplicate risk. A promoted risk follows its blocker. An imported
need also requires approval from the original provider and model.

## Replay

From the checkout, use the trusted signer file from the pinned signer commit,
including the configured fallback when applicable. Follow the
[signing guide](signing.md#sign-and-verify) to extract it.

```sh
node scripts/verify-record.js record.json --signers base.signers
```

The CLI prints JSON with `signedOff` and `violations` and exits 1 on rejection.
Every ended sign-off run stores `record.json`, signed off or not. A successful
diff review stores `receipt.json` beside it. Compare the SHA-256 of the recursively key-sorted compact record with the trusted receipt’s
`recordDigest`. Keep material object key order intact in the input file because
the live engine hashes snapshots using ordinary JSON serialization. With session
persistence enabled, extract `signoffRecord` from the saved session. Secret
scrubbing can change signed fields and prevent replay of that copy.

The verifier ignores the engine’s `claimed` result. It checks recorded facts and
rechecks SSH signatures using the supplied trust root. It cannot observe omitted
events, prove that a reviewer read the files, repeat quote matching or check
execution, authenticate local Git refs, or detect later attempts. Treat an
untrusted record without an authenticated digest as an assertion by its author.
Reading an audit record never restores a live signing session.

## Reproduce a sequence

```sh
SIGNOFF_MODEL_SEED=935671 SIGNOFF_MODEL_RUNS=200 node --test test/signoff-model.test.js
```

The suite reports the seed, sequence index and actions on failure. Every tenth
sequence must sign off. The generated runs use deterministic signature doubles
and cache reads of the fixture’s immutable Git objects. The mutation test uses
OpenSSH and checks the CLI, receipt, saved record and disagreement veto.
