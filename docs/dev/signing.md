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

### Software key (passphrase)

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

## Sign during a review

Fetch the merged enrolment commit first. The committed
`.github/consensus/allowed_signers` file determines which keys qualify.
Config, local branches and working-tree edits cannot enrol a signer.

1. Deliberation looks up the reviewed repository's remote default branch
   using `refs/remotes/origin/HEAD`, then `origin/master`, then `origin/main`.
2. Only if that repository has no such file does Deliberation check the
   plugin checkout's current branch upstream. It must be a remote-tracking
   branch. An existing empty list blocks fallback. An absent or empty list
   after lookup gives `no-signers`.

The report identifies the source for each signature as
`signers from <repo>@<ref>`. Any process running as your user can move local
Git refs, so local verification is advisory against a hostile local process.
The authoritative check belongs in the CI gate using the base branch from
GitHub. The current gate checks maintainer comments and does not yet verify
signatures or receipts.

### Confirm scope and accept claims

1. Inspect the `scope.json` returned by sign-off `init`. Check the decision,
   bar, exclusions, required checks, premises, initial material hash, lineage
   and loop id. If you agree, run `scope.command` in your own terminal.
   Touch your key or enter its passphrase at the prompt. Give the host
   your enrolled principal.
2. The host calls `confirm_scope` with the original `sessionId`, your `principal`
   and the output `signaturePath` ending in `.json.sig`. This works throughout
   the live run, including after convergence.
3. If the converged report lists unverified claims, inspect each one. To accept
   them, run `unverifiedAcceptance.command` yourself. The host then calls
   `accept_unverified` with the same loop id, principal and the new signature
   path. The payload binds the full ordered list, including sources and reasons.
   A changed list needs a new signature. The report keeps the claims visible.

The engine checks the signature against live state and returns
`signature-invalid` on failure. Keep the same server running. A saved record
cannot resume the loop for signing. Any run restored from disk permanently
fails qualification with `resumed-from-disk`.

Look under `$XDG_CACHE_HOME/deliberation/signoff/<sessionId>/` (default
`~/.cache/deliberation/signoff/<sessionId>/`) for payloads and signatures.
Only a signed-off Git diff review produces `receipt.json`. It binds the
repository, commits, diff, frame, outcome, review record digest and lineage.
The report names the key type for each signature. The receipt and terminal
reply include a boolean `signerHardware`. It is true for a hardware-signed
scope with no software signature, and false for a software or mixed set of
signatures or an unsigned scope. Even with both signatures,
`inline-delivery` and `checks-evidence` still prevent full sign-off today.

## Sign and verify

Inspect the entire JSON payload and confirm its inputs before signing.
For a version 1 scope payload in `scope.json`, run

```sh
node scripts/attest.js digest --payload scope.json
node scripts/attest.js sign --kind scope --payload scope.json \
  --key "$HOME/.deliberation-signing/deliberation_sk" --out scope.sig
git show origin/main:.github/consensus/allowed_signers > base.signers
node scripts/attest.js verify --payload scope.json --sig scope.sig \
  --signers base.signers --principal your-handle
```

Use a trusted copy of the signer file. The signing command checks that
`--kind` matches the payload and writes the armored signature to stdout if
`--out` is omitted. Verification prints one JSON line with `ok`, `principal`
and either `keyFingerprint`, `keyType` and `hardware` or an error. Exit codes
are 0 for success, 1 for failed verification and 2 for usage or input errors.

Each payload is a JSON object with `kind`, numeric `version: 1` and the fields below.
Brackets mark arrays. Use a boolean for `signedOff`, a positive integer for `pr`
and nonempty strings for the other scalar fields.

| Kind | Required fields |
| --- | --- |
| `scope` | `decision`, `bar`, `requiredChecks[]`, `premises[]`, `materialHash`, `lineageId` |
| `unverified-acceptance` | `sessionId`, `unverifiedDigest`, `items[]` |
| `receipt` | `repo`, `base`, `head`, `diffHash`, `frameHash`, `outcome`, `signedOff`, `missing[]`, `conditions[]`, `recordDigest`, `lineageId` |
| `attestation` | `repo`, `pr`, `head`, `receiptDigest` |
| `signers-change` | `oldSignersDigest`, `newSignersDigest` |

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
