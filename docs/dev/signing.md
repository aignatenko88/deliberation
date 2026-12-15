# Signing Deliberation payloads

Run `node scripts/attest.js` from this checkout with Node.js 18 or later and
OpenSSH `ssh-keygen` on your PATH. The script is standalone. The consensus
engine and the existing CI gate do not use these signatures yet.

## Enrol the first key

As the maintainer, connect your security key and generate a dedicated credential
on a trusted machine. Keep the default touch requirement.

```sh
ssh-keygen -t ed25519-sk -f "$HOME/.ssh/deliberation_sk"
ssh-keygen -lf "$HOME/.ssh/deliberation_sk.pub"
mkdir -p .github/consensus
printf 'maintainer@example.org %s\n' "$(cat "$HOME/.ssh/deliberation_sk.pub")" >> .github/consensus/allowed_signers
```

Replace `maintainer@example.org` with your principal throughout. Only the public
key line belongs in the repository. Keep the private key handle on your machine.
If the token requires P-256, use `-t ecdsa-sk`. The verifier accepts
`sk-ssh-ed25519@openssh.com` and `sk-ecdsa-sha2-nistp256@openssh.com` and rejects
`no-touch-required` or `cert-authority` anywhere in the signer options.

Open a pull request adding `.github/consensus/allowed_signers`. Check the key and
principal in the proposed file against the credential you just generated.
**Merge this first pull request yourself** after the required reviews. The first
key establishes trust. The tool refuses a missing, empty or comment-only base.

## Sign and verify

Inspect the entire JSON payload and confirm its inputs before touching the key.
For a version 1 scope payload in `scope.json`, run

```sh
node scripts/attest.js digest --payload scope.json
node scripts/attest.js sign --kind scope --payload scope.json \
  --key "$HOME/.ssh/deliberation_sk" --out scope.sig
node scripts/attest.js verify --payload scope.json --sig scope.sig \
  --signers .github/consensus/allowed_signers --principal maintainer@example.org
```

Use a trusted copy of the signer file. The signing command checks that
`--kind` matches the payload and writes the armored signature to stdout if
`--out` is omitted. Verification prints one JSON line with `ok`, `principal`
and a fingerprint or error. Exit codes are 0 for success, 1 for failed
verification and 2 for usage or input errors.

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
  --key "$HOME/.ssh/deliberation_sk" --out change.sig
node scripts/attest.js verify-signers-change --base base.signers --new new.signers \
  --sig change.sig --principal maintainer@example.org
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
