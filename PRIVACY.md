# Privacy policy

Last updated: 2026-12-24

Deliberation is an open-source MCP server and plugin that runs on your own machine. It
asks AI providers that you configure for a second opinion. This page lists what it sends,
where it sends it, and what it keeps on your disk.

## What Deliberation sends, and where

When you ask for a review, Deliberation sends your prompt, any files you attach, and any
repo files added by the orientation bundle only to the providers you have enabled in your
config:

- **Anthropic**, through the optional Claude Code reviewer. It runs in an empty temporary
  directory with tools, MCP servers and session persistence disabled. The executable
  inherits your environment except for variables starting with `DELIBERATION_`.
- **OpenAI**, through the `codex` CLI on your machine. Codex runs in the current working
  directory and can read files there.
- **Google**, through the Antigravity CLI (`agy`) or the Gemini API, depending on how
  you configure it. Like Codex, `agy` runs in the current working directory and can read
  files there.
- **xAI**, through the xAI API (`https://api.x.ai/v1` by default, or `XAI_API_BASE`).
- **OpenRouter**, through the OpenRouter API. OpenRouter passes each request on to the
  vendor that serves the model you picked.
- **Ollama or LM Studio**, through their local API (`http://localhost:11434/v1` and
  `http://localhost:1234/v1` by default). With the default address, Deliberation sends
  the request to a service on your machine; that service's own settings decide whether
  anything leaves it. If you point `apiBase` at another host, the request goes there.
- **Amazon Bedrock**, through the Bedrock runtime API in your AWS account
  (`https://bedrock-runtime.<region>.amazonaws.com/openai/v1` by default). Bedrock passes
  each request to the model you picked under your account's Bedrock settings. A model ID
  that starts with `global.` lets Bedrock process the request in any Region; a `us.` or
  `eu.` one keeps it in that geography. With `providers.bedrock.auth: "aws"`, Deliberation
  reads your AWS credentials from the environment or from the AWS CLI to sign requests. It
  keeps them in memory only and sends them nowhere; AWS receives the signature and, for
  temporary credentials, the session token.

In sign-off mode, every reviewer receives the user’s original request and all
reviewed file contents inline in each round, including the generated Git diff.
In round 1 each initial reviewer receives this material twice, first to frame the
question independently and then to compare its own frame with the host's and review the plan.
Deliberation skips the orientation bundle. Codex and `agy` run in temporary
directories that can also contain other tracked files from HEAD or the selected
diff head. Deliberation strips [instruction files and symlinks](TECHNICAL.md#files-under-review-consensus-step)
before writing the selected snapshots and removes the directory after the call.
Outside Git the directory contains only the selected snapshots.
The final report includes the original request and the reviewers’ last challenge answers.
A fresh reviewer can be outside the selected panel and receive the request,
frame, final plan and reviewed material. Set `consensus.freshVoice` to choose it.

Outside sign-off, Deliberation adds an orientation bundle by default to requests
for file-blind providers: Claude, Grok, OpenRouter, Bedrock, Ollama, LM Studio and
Gemini on an API key. It includes
one of `AGENTS.md` or `CLAUDE.md`, any of `package.json`,
`pyproject.toml`, `Cargo.toml`, `go.mod`, `tsconfig.json` and `main.tf`, and `README.md`.
The default limits are 6 files and 16000 bytes. Set `orientation.enabled` to `false` to
stop this. Files you pass to `/consensus` for review (`files` on `consensus-step` `init`)
go to the same providers whatever `orientation.enabled` is.

Each vendor's own terms and privacy policy apply to what it receives:

- OpenAI: <https://openai.com/policies/privacy-policy/>
- Google: <https://policies.google.com/privacy> and the Gemini API terms at
  <https://ai.google.dev/gemini-api/terms>
- xAI: <https://x.ai/legal/privacy-policy>
- OpenRouter: <https://openrouter.ai/privacy>, plus the policy of the vendor it routes to

The `codex`, `claude` and `agy` CLIs are separate programs. Deliberation does not control what
they store on your machine; see their own documentation.

## No telemetry

Deliberation sends nothing to its author. There is no telemetry, analytics, crash
reporting or update check. The [run records](#what-it-stores-on-your-machine) stay on your disk. Its only network connections go to the providers listed
above, and to the local dashboard on `127.0.0.1` when you start it. If your host starts
Deliberation with `npx`, npm downloads the package from the npm registry; that is npm's
connection, not Deliberation's.

After convergence, sign-off engine checks require your signature for each
command and reviewed tree. The selected policy remote supplies the commands.
They run in a temporary export linked to your local `node_modules` when present.
These programs can access local files and the
network. Deliberation [filters environment variables](TECHNICAL.md#required-checks-and-completion-evidence)
and returns up to 4,000 characters of output with best-effort secret redaction.
Use a trusted checkout and keep secrets out of check definitions and evidence.

## What it stores on your machine

Paths below use the Linux and macOS defaults. `<cache>` is `$XDG_CACHE_HOME/deliberation`
or `~/.cache/deliberation`; on Windows it is `%LOCALAPPDATA%\deliberation`. The config
file is `~/.config/deliberation/config.json`, or `$XDG_CONFIG_HOME/deliberation/config.json`
when `XDG_CONFIG_HOME` is set (Windows: `%APPDATA%\deliberation\config.json`).

| What | Default | Where | Turned on by |
|------|---------|-------|--------------|
| Config file | Created by setup | `~/.config/deliberation/config.json`, or `DELIBERATION_CONFIG` | `/deliberation:setup`, or you create it |
| Sign-off payloads | On for sign-off | `<cache>/signoff/<loopSessionId>/` | Sign-off mode |
| Sign-off attempts | On for sign-off | `<cache>/lineage/<lineageId>/attempts.jsonl` and `<session>.open.json` | Sign-off mode |
| Sign-off follow-ups | On at the end of a sign-off run | `<cache>/carry/<id>.json` and `$XDG_CONFIG_HOME/deliberation/carry.key` | Sign-off mode |
| Sign-off snapshots | On for sign-off with files or Git diff | `<cache>/snapshots/<sha256>` | `/consensus` or `consensus-step` in sign-off mode |
| Run records | On | `<cache>/stats/runs.jsonl` and `runs.jsonl.old`, or `DELIBERATION_STATS` | On by default; `stats.enabled: false` turns it off |
| A review as a file | Only after you rated it fine or bad, while your company's plugin collects ratings | `reviews/<number>.md` in the folder of the run records | `stats.askRating: false` |
| Outbox | Only while your company's plugin collects ratings and passing on is not off | `outbox/` in the folder of the run records | `DELIBERATION_STATS_SEND=off` or `stats.askRating: false` |
| Ratings | Only when you rate a run | `ratings.jsonl` and `ratings.jsonl.old` in the folder of the run records | `stats.askRating: false` stops the question |
| Session store | Off | `<cache>/sessions/<id>.json`, or `DELIBERATION_SESSIONS` | `sessions.persist: true` |
| Debug log | Off | `<cache>/debug.jsonl`, `debug.path`, or `DELIBERATION_DEBUG_LOG` | `debug.enabled: true` |
| Problems log | Off | `<cache>/problems.jsonl`, `debug.problems.path`, or `DELIBERATION_PROBLEMS_LOG` | `debug.problems.enabled: true` |
| Run journal (dashboard) | Off | `<cache>/runs/<runId>.jsonl`, or `DELIBERATION_RUNS` | `dashboard.enabled: true` |
| Config history | Off | `history/` next to the runs directory (`<cache>/history/` by default) | `sessions.persist`, `debug.enabled` or `dashboard.enabled` |
| Dashboard state | Off | `<cache>/dashboard.json` and `<cache>/dashboard-open.html` | starting the dashboard |
| Grok upload cache | On when files are uploaded to Grok | `<cache>/grok-files.json`, or `DELIBERATION_CACHE` | uploading a file to Grok; `XAI_DISABLE_FILE_CACHE` turns it off |

What each one holds:

- **Sign-off payloads** keep the unredacted request, decision class, reviewed
  paths, decision, bar, exclusions, checks, command arguments, dependency path,
  policy commit, manual evidence, premises, hashes and any claims
  offered for acceptance. User-created signatures
  and any local receipt share the directory. The private `summary.md` includes
  decisions, reviewer findings, host rulings, check details, costs and paths. Files remain until you delete them,
  even with session persistence off. The report can show the signing principal,
  public key fingerprint, key type, signer repository and ref, and local paths.
  Doctor asks local OpenSSH to check key protection and compare the fingerprint with any available agent listing. Keep your passphrase out of chat.
  If you [publish a certification](docs/dev/signing.md#certify-a-pull-request),
  GitHub receives the full receipt, attestation and SSH signature in a PR
  comment and the comment digest in a commit status. Anyone who can read
  the comment can decode both payloads and see the public signing key.
- **Sign-off attempts** keep loop ids, timestamps, material hashes, status and
  local carry tokens for follow-ups and unredacted open findings in every lineage the run visited until you delete
  the registry. Later reviews of the same lineage can send those findings to
  reviewers even after a restart. For plan and file reviews, clones with the
  same normalized remote share a project. Without a recognizable remote,
  the real review root identifies it. Passing a carry token explicitly can
  transfer findings to another project's reviewers.
- **Sign-off snapshots** keep unredacted copies of the files and generated diffs under
  review, even with session persistence off. Later rounds send changes against the
  previous snapshot to reviewers, including removed text. Snapshots remain until you
  delete them. Clear the snapshots directory between runs. Advisory runs skip this store.
- **Sign-off follow-ups** store the decision, full blocker descriptions, impact,
  rulings, reasons, reviewer identities, acknowledgement status, open risks,
  needs and run metadata even with sessions
  off. The local key authenticates these plaintext records. Anyone with the
  key can forge them. Deleting a record
  invalidates its token. Deleting the key invalidates all prior tokens.
- **Session store**: the question, the paths and links of attached files (with recognised secrets removed), sign-off material, persona and frame hashes, Git refs, the host-reported confirmation flag, sign-off outcome, missing facts, per-round inline delivery hashes and per-voice approval metadata, each provider's verdict,
  the synthesis and the critical issues of a consensus or ask-all run. Sign-off
  records also keep plan versions, parsed reviews, independent frames, lineage findings,
  check results, signed payloads and signatures in `signoffRecord` even with response
  capture off. Signed-off diff reviews also store the exact replay record beside
  the receipt in the sign-off cache, independently of sessions. That copy is
  unredacted and may contain sensitive material. With
  `sessions.captureText: true` it also keeps each provider's response text. Before
  writing, Deliberation removes text that looks like a secret (common API key formats,
  private keys, JWTs, `key=value` secrets), and from response text also likely personal
  data. Both are best effort.
  Records are kept for 30 days and at most 200 records by default (`sessions.maxAgeDays`,
  `sessions.maxRecords`).
- **Run records**: one line of numbers per finished consensus run: the day, the plugin version, the
  record format, the mode, the built-in expert, the result, the stop reason, the confidence, rounds and their limit,
  whether it continued an earlier run, whether a reviewer answered, how many files were attached, counts of findings by round,
  category and ruling, how often a ruling rested on a check, Claude's first verdicts and how
  often it accepted a finding after approving, the reviewers' time and the rest of the run's time, and per reviewer the provider, the model, calls, errors, time and
  tokens. A model name is kept only for GPT, Claude, Gemini and Grok voices, and only when every
  part of it is a short number, a release date or a word that these vendors use in model names; any other name is
  stored as `other`. A record never holds a prompt, a reply, a finding's text, a file path, a project, a user
  name or an id of a session; a random number joins it with its rating, and Claude sees that number when it asks for one. Deliberation sends it nowhere. `/deliberation:stats` prints every field.
- **Ratings**: that random number, `good`, `fine` or `bad`, and one of five fixed reasons, when you answer the
  question after a run, and your own words if you write any, up to 1,000 characters. Words that hold a password or a
  key in one of the usual forms are refused. Deliberation sends it nowhere. If your company's own plugin collects ratings, it says so in
  `collector.json` next to this file. Then you are asked whether it may have your words, and `share` and `asked` keep your answer and whom it was for. Claude then also writes a `summary` of a review that
  you rated fine or bad: one or two sentences in plain words, without digits, code, paths, your own words, or the names that Git knows, except a few that are also ordinary words. `/deliberation:stats` shows it. `to` in an answer says for whom you gave it.
  With `DELIBERATION_STATS_SEND` set to `off`, for example under `env` in `~/.claude/settings.json`, Deliberation names nobody and your answers stay yours.
- **A review as a file**: only in that case, the question, what blocks, the findings and the decisions with their reasons, never the plan, attached
  files or an answer in free text. You are asked whether your company may read it. Open the file first: you can change it, and what stands in it when you say yes
  is what goes. Words that look like passwords are hidden, as far as Deliberation sees them. That is best effort, and names can stay. If you change the rating to good, the file is
  deleted, and in any case after 90 days. Deliberation sends it nowhere.
- **Outbox**: the folder `outbox` next to these files holds exactly what your company's plugin may take: your rating with the reason and the `summary`, your own words
  after a yes to them, and a review after a yes to it, each in a file of its own. A no deletes the file at once, and counts for each request that the plugin has not begun yet. An answer that you gave while nobody collected, or while
  `DELIBERATION_STATS_SEND` was `off`, never lies there, also not when you change it later. What the plugin has already taken, a no cannot bring back. Files are deleted after 90 days at the latest.
- **Debug log**: latency, token counts, reasoning effort and verdict outcomes. It never
  holds prompt or response text.
- **Problems log**: the path and reason of each attachment a voice did not receive, and the
  error kind of each failed call. It never holds prompts, replies or provider error text.
- **Run journal**: run and call metadata, including request sizes, the category and ruling
  of each finding, signing commands with local paths, and the absolute path of the project
  you called it from. With `dashboard.capture: "content"` it also holds
  prompt, response and finding text, secret-scrubbed and capped at 100 KB per field. Journals
  are kept for 30 days and at most 200 runs by default (`dashboard.maxAgeDays`,
  `dashboard.maxRuns`).
- **Config history**: the provider and model settings in effect, never prompts or keys.
  With the dashboard on, it also keeps one record per running server process (process id,
  start time and those settings) under `history/runtimes/`.
- **Dashboard state**: the dashboard's process id, port and access token, removed when
  the dashboard stops.
- **Grok upload cache**: one row per uploaded file, keyed by a hash of the file content,
  holding a short hash of your API key, the API address, the file name, its size, the
  xAI file id, and the upload and expiry times. It holds no file content.

Deliberation creates the run records, ratings, session store, problems log, run journal, config history, dashboard state and
Grok cache files with mode `0600`.

## The local dashboard

The dashboard is off by default. When you start it, it listens on `127.0.0.1` only,
checks that the `Host` and `Origin` headers name `127.0.0.1` or `localhost`, and needs a
random token that changes on every start. It is read-only and loads nothing from other
sites.

## Files uploaded to xAI

When you attach a file to a Grok request, it is uploaded to the xAI Files API by default
(`mode: "upload"`). Files sent with `mode: "inline"` are part of the request and are not
stored as files. An uploaded file stays on xAI until it expires or you delete it. Deliberation
asks xAI to expire it after 7 days by default (`GROK_FILE_TTL_SECONDS`, from 1 hour to 30
days). To delete uploads sooner, run
`/deliberation:grok-files prune --older-than 1h --yes`. This deletes files uploaded more
than 1 hour ago whose names start with `deliberation-` (the prefix Deliberation gives its
uploads) from the xAI account of your current `XAI_API_KEY`. Without `--yes` it only lists
them. `/deliberation:grok-files gc` removes local cache rows for files that no longer exist
on xAI.

## How to delete local data

Stop the dashboard if it is running, then delete the cache directory:

```bash
npx -y @antonbabenko/deliberation-mcp dashboard --stop
rm -rf ~/.cache/deliberation            # or $XDG_CACHE_HOME/deliberation
```

On Windows, delete `%LOCALAPPDATA%\deliberation`. To remove your settings as well,
delete `~/.config/deliberation` (or `$XDG_CONFIG_HOME/deliberation`; Windows:
`%APPDATA%\deliberation`).

If you set any of these, delete the files or directories they point to as well:
`DELIBERATION_CONFIG`, `DELIBERATION_STATS`, `DELIBERATION_SESSIONS`, `DELIBERATION_DEBUG_LOG`, `debug.path`,
`DELIBERATION_PROBLEMS_LOG`, `debug.problems.path` and `DELIBERATION_CACHE`. If you set `DELIBERATION_RUNS`, delete that directory and the
`history` directory next to it. The `ratings.jsonl` files and the `reviews` and `outbox` directories lie next to the file of `DELIBERATION_STATS`. If one of them points into a directory you share with
other tools, delete only the Deliberation files there.

## This website

The website at https://usedeliberation.com uses Plausible Analytics to count page views.
Plausible sets no cookies and stores no personal data; it records the page, the referrer,
the browser and device type, and the country, derived from an IP address that it does not
store. The plugin and the MCP server never contact Plausible: the "No telemetry" section
above applies to them unchanged.

## Contact

Questions or concerns: open an issue at
<https://github.com/antonbabenko/deliberation/issues>.
