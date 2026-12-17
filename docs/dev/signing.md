# Signing Deliberation payloads

Run `node scripts/attest.js` from this checkout with Node.js 18 or later and
OpenSSH `ssh-keygen` on your PATH. Start the server from this checkout with
`node server/mcp/index.js` so the printed path points to the signing script.
The standalone npm bundle does not include the script. The host prints the command. **Only you run it.**

## Enrol the first key

Choose one of these paths on a trusted machine. Use a dedicated signing key.
The default for `consensus.signingKey` is `~/.deliberation-signing/deliberation_sk`.
Change it if you keep your credential elsewhere.

### Hardware key (recommended)

Connect your FIDO2 key and keep the default touch requirement.

```sh
mkdir -m 700 -p ~/.deliberation-signing && ssh-keygen -t ed25519-sk -f ~/.deliberation-signing/deliberation_sk
```

Use `-t ecdsa-sk` if your token requires P-256.

### Software key

```sh
mkdir -m 700 -p ~/.deliberation-signing && ssh-keygen -t ed25519 -f ~/.deliberation-signing/deliberation_sk
```

Set a strong passphrase when prompted. The signing script refuses a software
key with an empty passphrase. To protect an existing key, run
`ssh-keygen -p -f ~/.deliberation-signing/deliberation_sk`.

- **Never type the passphrase into an agent chat.** Run the sign command in
  your own terminal window, never through the host agent.
- Keep the key outside `~/.ssh`. Desktop keyrings such as GNOME Keyring can
  advertise every key there through their SSH agent. Never add this key
  with `ssh-add`. Once the agent has the unlocked key, any process running
  as your user can sign without the passphrase.
- Reserve the key for signing. The `AddKeysToAgent` setting in `~/.ssh/config`
  has no effect on this key as long as you never use it for SSH logins.

This protection is weaker than a hardware touch. A host agent running as your
OS user can read the private key file. Malware or an agent that captures the
passphrase could sign. The signing script removes `SSH_AUTH_SOCK` before it
runs `ssh-keygen` so it always uses the key file. Verification can identify
a software key but cannot prove that a passphrase protected it.

### Publish the public key

Use your GitHub handle as the principal. Replace `your-handle` throughout.
The signer list is public, so leave out your email address and strip the
key comment, which can contain your username and machine name.

```sh
ssh-keygen -lf ~/.deliberation-signing/deliberation_sk.pub
mkdir -p .github/consensus
printf 'your-handle %s\n' "$(cut -d' ' -f1,2 ~/.deliberation-signing/deliberation_sk.pub)" >> .github/consensus/allowed_signers
```

Only the public key belongs in the repository. The file can mix
`sk-ssh-ed25519@openssh.com`, `sk-ecdsa-sha2-nistp256@openssh.com` and
`ssh-ed25519` entries. The verifier rejects other key types and the
`no-touch-required` and `cert-authority` options.

Open a pull request adding `.github/consensus/allowed_signers`. Check the key and
principal in the proposed file against the credential you just generated.
**Merge this first pull request yourself** after the required reviews. The first
key establishes trust. The tool refuses a missing, empty or comment-only base.

## Signing window

From a trusted checkout, start `node scripts/attest.js watch` in your own
terminal. **Never let the host start it.** The host runs as your OS user and
can write requests. Only trust prompts from the process you started. Check
the request against your own inputs before you sign. Type your passphrase
only for `ssh-keygen` in that terminal, or with `--popup` into the popup
(see its limits below).

Every two seconds the window checks the sign-off cache for unsigned scopes,
unverified claims and manual checks, newest first. It shows the fields and
changes since your last signature of that kind. In the terminal, Enter
declines. A declined request returns when its payload changes or you restart.
The window also shows recent runs, elapsed time, usual reviewer times when
known and final progress. With `notify-send` you get alerts for new requests,
slow steps and finished reviews.

The [dashboard](../../SETUP.md#dashboard) can show the same signing command with a copy button.
It never signs. Check the request before you run the command, as with the one in the chat.

Use `--key <path>` to override `~/.deliberation-signing/deliberation_sk` and
`--dir <path>` to override `$XDG_CACHE_HOME/deliberation/signoff` (default
`~/.cache/deliberation/signoff`).

Add `--popup` to sign in one Zenity window. It shows the request, takes the
passphrase and has the buttons **Sign** and **Do not sign**; Enter signs. An
empty passphrase signs nothing, and three wrong ones count as declined. A long
request is shortened there, and **Show everything** opens all of it. What you
type into the terminal while this passphrase popup is open is discarded.

**The popup cannot prove that it is genuine.** Any program of your user, the
host included, can open a window that looks the same, or read the passphrase
on its way to `ssh-keygen`. If that matters for a signature, use a hardware key.
Type the passphrase only right after the terminal has shown the same request.

A hardware key gets a yes or no popup instead, then `ssh-keygen` asks for the
touch. `--popup --askpass <path>` also shows the yes or no popup, and is the
only way to sign without a terminal: use a trusted GUI askpass helper. Missing
Zenity falls back to the terminal. Give the host your enrolled principal
after signing. Receipts and PR certification stay separate.

## Sign during a review

Fetch the merged enrolment commit first. The committed
`.github/consensus/allowed_signers` file determines which keys qualify.
Config, local branches and working-tree edits cannot enrol a signer.

Check fetch URLs with `git remote -v`. Set `consensus.policyRemote` to
`"fork"` or an ordered list such as `["fork", "origin"]`. Deliberation selects
the first name present in each clone. With no match, a single remote wins
and multiple remotes produce `policy-remote-ambiguous`. If the selected
remote lacks HEAD, verify the URL and run `git remote set-head <remote> -a`.

Inspect the `policy` returned at init. Its commit supplies `checks.json` and
`allowed_signers` under `.github/consensus/`. If the signer file is absent,
verification returns `no-signers` naming the ref unless you explicitly set
`"signersFallback": {"repo": "/absolute/path/to/keys", "remote": "origin"}`
inside `consensus` in your user config. An empty list blocks signing even
with a fallback. The fallback never supplies checks.

Trust this checkout only if its keys may authorize commands in every review
repository lacking a signer file. Verify the exact named remote and its HEAD.
Inspect the additional `signersPolicy` returned at init. The report labels
fallback signatures `signers from <repo>@<ref> (configured fallback for <primary repository>)`.
A change to either policy commit invalidates existing signatures and checks,
even for an unrelated change. Restart the review on `stale-policy`.

Any process running as your user can move local
Git refs, so local verification is advisory against a hostile local process.
For pull request certifications, CI verifies the signature with the signer
list from GitHub at the exact base commit. The informational
`consensus-review` check reads maintainer comments separately.

### Confirm scope and accept claims

1. Inspect the `scope.json` returned by sign-off `init`. Check your original
   request, decision class, decision, bar, exclusions, required checks, premises,
   sorted review paths, initial material hash, current lineage and loop id.
   If you agree, run `scope.command` in your own terminal.
   Touch your key or enter its passphrase at the prompt. Give the host
   your enrolled principal.
2. The host calls `confirm_scope` with the original `sessionId`, your `principal`
   and the output `signaturePath` ending in `.json.sig`. This works throughout
   the live run, including after convergence. If the reviewed paths or lineage
   change, inspect the updated `scope.json` and sign again if you agree. The
   report lists added and removed paths against your last signature. A removed
   path still prevents full sign-off.
3. If the converged report lists unverified claims, inspect each one. To accept
   them, run `unverifiedAcceptance.command` yourself. The host then calls
   `accept_unverified` with the same loop id, principal and the new signature
   path. The payload binds the full ordered list, including sources and reasons.
   A changed list needs a new signature. The report keeps the claims visible.
4. After convergence, the host calls `run_checks` for the required engine
   checks. Inspect each `check-run` payload, including the command, export tree,
   policy commit, plan version, plan hash and linked dependencies. Sign only if you trust the code,
   scripts and dependencies to run with your permissions. The temporary
   export includes reviewed file overlays and links your local `node_modules`
   when present. It has a fresh home but can access your files and network.
   For untrusted code use an isolated environment. Run each printed signing
   command yourself. The host repeats `run_checks` with your `signaturePath`
   and `principal` for that one execution, then presents any next request.
5. For each manual check, give the host your completion evidence
   (1–8,000 characters). The host calls `attest_check` with the exact check
   and evidence. Inspect `check-evidence-<digest>.json` and run the printed
   command yourself in your own terminal. The host repeats `attest_check`
   with the original loop id, check, principal and signature path. The
   signature binds your evidence to that session, policy commit, plan version, SHA-256 of the
   exact plan text, reviewed Git tree, material and lineage. A changed plan or material needs
   new evidence. An engine check cannot be signed
   manually.

The engine checks the signature against live state and returns
`signature-invalid` on failure. Keep the same server running. A saved record
cannot resume the loop for signing. Any run restored from disk permanently
fails qualification with `resumed-from-disk`.

Look under `$XDG_CACHE_HOME/deliberation/signoff/<sessionId>/` (default
`~/.cache/deliberation/signoff/<sessionId>/`) for payloads and signatures.
Every ended sign-off run writes a [replayable record](signoff-invariants.md#replay) to `record.json`. Only a signed-off Git diff review also produces `receipt.json`. The receipt binds the
repository, loop id, target branch and commit, merge base, head, diff,
frame, outcome, review record digest and lineage. A check rerun removes the
receipt, record and local qualification digest. The result after the rerun writes a new record,
and a new receipt once the session qualifies again.
The report names the key type for each signature. The receipt and terminal
reply include a boolean `signerHardware`. It is true for a hardware-signed
scope with no software signature, and false for a software or mixed set of
signatures or an unsigned scope. This includes signatures on manual checks.

## Certify a pull request

Start with a signed-off run on an engine-built Git diff. You need the actual
`receipt.json` from that run, an enrolled key, and an authenticated GitHub CLI
(`gh`) with permission to read the repository, post comments, submit reviews
and set statuses.
Use a trusted checkout for the scripts. Follow the
[review levels](../../AGENTS.md#review-before-merge-required) before merging.

Review against the named base branch (for example, `origin/main`). A bare
commit ID alone cannot identify the intended branch. Retargeting requires
a fresh review and signature, even with the same diff. A base push keeps the
certification while the merge base and diff are unchanged.
Use the same local sign-off cache for preparation and publication. Both
commands compare the receipt with the current session's `qualification.sha256`
and `receipt.json`. If a rerun invalidates the evidence, discard the earlier
proposal and signature. Move them aside before preparing a new proposal.

Push the exact reviewed commit to the pull request. Once GitHub shows it as
the head, you or the host agent can prepare the attestation. Replace the
directory and PR number in this example.

```sh
dir="$HOME/.cache/deliberation/signoff/SESSION_ID"
node scripts/certify.js prepare --receipt "$dir/receipt.json" --pr 42
node scripts/attest.js digest --payload "$dir/receipt.json"
```

Preparation, publication and verification require a receipt with
`outcome: "converged"`, `signedOff: true` and `missing: []`.
Preparation uses the receipt's repository. Pass `--repo owner/name` to check
it explicitly. Inspect the receipt and the new `attestation.json` beside it.
Check the repository, PR number, target branch and SHA, full head SHA and receipt digest. The first
attestation has `seq` 1 and an empty `prev`. Each later one increments `seq`
and binds the preceding attestation's digest, even across pushes.

**Sign and publish yourself in your own terminal.** Run the printed signing
command, adjusting the default key path if needed. Then publish the result.

```sh
node scripts/attest.js sign --kind attestation --payload "$dir/attestation.json" \
  --key "$HOME/.deliberation-signing/deliberation_sk" --out "$dir/attestation.sig"
node scripts/certify.js publish --receipt "$dir/receipt.json" --pr 42 \
  --attestation "$dir/attestation.json" --sig "$dir/attestation.sig"
```

Publication rechecks the head, chain and signature against GitHub's base
commit. If no submitted review references this head, publication adds a
COMMENT review to preserve the commit ID across pushes. It registers the
exact comment digest as `consensus-cert-pr-42-<seq>` on the head, sets
`consensus-cert-pr-42` pending, then posts the receipt, attestation and
signature as one comment. Use the status for your PR number on shared heads.
Leave the comment intact. Deleting it blocks further certifications even
after a push. If publication stops after registration, retry with the same
files while the session still qualifies. CI checks the latest published
certification. A local rerun cannot notify GitHub about an earlier publication.

A successful check shows that a maintainer's enrolled key approved the local
engine's receipt for this exact head and diff. It cannot establish that the
engine ran unmodified on that machine or that the decision was correct.
**The `consensus-cert` workflow is informational.** It does not block a merge.

To repeat CI's verification locally, fetch both commit histories into the
trusted checkout and supply the full commit IDs and base branch name.

```sh
node scripts/verify-certs.js --repo owner/name --pr 42 --head "$head" \
  --base-sha "$base" --base-ref master --merge-base "$(git merge-base "$base" "$head")"
```

When the original loop directory is present, local verification also rejects
superseded evidence. Without it, verification uses published evidence alone.
The verifier prints one JSON line with `ok`, `state` and `description` and
exits zero only on success.

## Sign and verify

Inspect the entire JSON payload and confirm its inputs before signing.
Set `POLICY_COMMIT` to the verified commit from init. For a version 1 scope payload in `scope.json`, run

```sh
node scripts/attest.js digest --payload scope.json
node scripts/attest.js sign --kind scope --payload scope.json \
  --key "$HOME/.deliberation-signing/deliberation_sk" --out scope.sig
git show "$POLICY_COMMIT":.github/consensus/allowed_signers > base.signers
node scripts/attest.js verify --payload scope.json --sig scope.sig \
  --signers base.signers --principal your-handle
```

Use a trusted copy of the signer file. The signing command checks that
`--kind` matches the payload and writes the armored signature to stdout if
`--out` is omitted. Verification prints one JSON line with `ok`, `principal`
and either `keyFingerprint`, `keyType` and `hardware` or an error. Exit codes
are 0 for success, 1 for failed verification and 2 for usage or input errors.

Each payload is a JSON object with `kind`, numeric `version: 1` and the fields below.
Brackets mark arrays. Use a boolean for `signedOff`, a positive integer for `pr` and `planVersion`
and nonempty strings for the other scalar fields.

| Kind | Required fields |
| --- | --- |
| `scope` | `userRequest`, `decisionClass`, `paths[]`, `decision`, `bar`, `requiredChecks[]`, `premises[]`, `materialHash`, `lineageId` |
| `check-run` | `sessionId`, `policyCommit`, `check`, `argv[]`, `tree`, `materialHash`, `planVersion`, `planHash`, `nonce` |
| `check-evidence` | `sessionId`, `policyCommit`, `check`, `evidence`, `tree`, `planVersion`, `planHash`, `materialHash`, `lineageId` |
| `unverified-acceptance` | `sessionId`, `unverifiedDigest`, `items[]` |
| `receipt` | `repo`, `base`, `head`, `diffHash`, `frameHash`, `outcome`, `signedOff`, `missing[]`, `conditions[]`, `recordDigest`, `lineageId` |
| `attestation` | `repo`, `pr`, `head`, `receiptDigest` |
| `signers-change` | `oldSignersDigest`, `newSignersDigest` |

Certification also requires the engine receipt's `sessionId`, `targetRef` and
`targetSha`. The attestation binds the receipt digest, `seq` and `prev`.

The engine includes `sessionId` and any nonempty `outOfScope` in scope payloads.
It sorts `paths` before signing, including `review.diff` for a generated Git diff.
An empty path list represents a plan-only review.

The signature covers the exact canonical UTF-8 JSON, including extra fields, in
the namespace `deliberation-signoff@v1`. Object keys are sorted recursively,
array order is preserved and formatting whitespace is removed. The digest is
the lowercase hexadecimal SHA-256 of those same bytes.

## Rotate a key

Generate the replacement under a new filename. Save the signer file from the
trusted base commit as `base.signers` and prepare the proposed file as
`new.signers`. Compare both with the actual pull request blobs. Build the
rotation payload from the exact file bytes, including comments and line endings.

```sh
node - <<'NODE' > change.json
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");
console.log(JSON.stringify({
  kind: "signers-change", version: 1,
  oldSignersDigest: hash("base.signers"), newSignersDigest: hash("new.signers")
}));
NODE
node scripts/attest.js sign --kind signers-change --payload change.json \
  --key "$HOME/.deliberation-signing/deliberation_sk" --out change.sig
node scripts/attest.js verify-signers-change --base base.signers --new new.signers \
  --sig change.sig --principal your-handle
```

Use an **existing** key to sign. Verification reconstructs the payload from the
two files and checks authorization only against the base. A replacement key
cannot authorize its own addition. If either file changes, sign again.

## What a signature proves

For a trusted, hardware-backed credential, a successful verification shows
that the key holder touched the authenticator for this exact canonical payload.
The verifier checks the [signed user-presence flag](https://github.com/openssh/openssh-portable/blob/V_9_6_P1/PROTOCOL.u2f#L160-L201)
as well as the OpenSSH signature, principal and namespace. Enrolment is where
the maintainer establishes that the key is genuine hardware. The public key
alone provides no hardware provenance.

An agent running as the same OS user can request a signature or change local
files. A touch cannot establish that the engine was unmodified, that the
displayed decision matched the bytes submitted to the key, or that the
decision was correct. Verify independently against trusted inputs.
