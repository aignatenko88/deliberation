# Setup & Configuration

How to configure Deliberation: the two expert modes, the `config.json` schema and its
sections, OpenRouter model records, and opt-in session persistence. For provider
internals, environment variables, and manual MCP setup, see [TECHNICAL.md](TECHNICAL.md).

## Modes

Every expert supports two modes, chosen automatically from your request:

| Mode | Sandbox | Use when |
|------|---------|----------|
| Advisory | `read-only` | Analysis, recommendations, reviews |
| Implementation | `workspace-write` | Making changes, fixing issues |

## Quick setup: `init`

```bash
npx -y @antonbabenko/deliberation-mcp init
```

`init` is the fastest way to a working config on any host. `/deliberation:setup` runs it first.
In order, it:

1. Finds the credentials you already have: a logged-in `codex` CLI, `agy` on `PATH`,
   `XAI_API_KEY`, `OPENROUTER_API_KEY` and a Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK`.
   A Gemini API key in `GEMINI_API_KEY` counts as Gemini found; `--gemini` seats it as a
   voice. Your AWS credentials
   are used only when you pass `--bedrock` or the config already has
   `providers.bedrock.auth: "aws"`; otherwise init at most says that it found them. Key
   values are never printed.
2. Writes the config at the normal path (`DELIBERATION_CONFIG` wins). With a logged-in
   `codex`, a new file holds the [GPT panel](#more-gpt-voices-on-one-codex-login) and nothing
   else: `providers.codex.model` with its efforts, one `provider: "codex"` model record, and
   `enabled: false` for Gemini, Grok and OpenRouter, found or not. init names the ones it
   found and left off; set `providers.<name>.enabled` to `true` to seat one. Without `codex`
   but with Bedrock (its API key, or `--bedrock`), a new file holds the same two GPT models as
   [Bedrock records](#gpt-without-the-codex-cli) and turns the other providers off.
   `--bedrock` seats Bedrock even when `codex` is there. With neither, a new file enables each
   provider it found and has no model records, so `OPENROUTER_API_KEY` alone gives the
   [built-in panel](#one-key-quickstart). An existing file only gains the missing
   `providers.<name>.enabled: true` flags; init shows them as a diff, asks on a terminal, and
   applies them without asking only with `--yes`. An `enabled: false` is kept, and so are
   your model pins. `--bedrock` is a request, so it does more to an existing file: see
   [GPT without the Codex CLI](#gpt-without-the-codex-cli). `--gemini` is a request too: on a
   new or an existing file it adds Gemini 4 Carbon over your Gemini API key next to whatever
   else is seated: see [Gemini as a voice](#gemini-as-a-voice).
3. Pings each enabled provider, and each `provider: "codex"` or `provider: "bedrock"` record,
   with one tiny prompt and prints `OK` or `FAIL <errorKind>`. A GPT voice is pinged at its
   own ask effort, so a model that rejects the configured effort fails here and not on the
   first real call. A failed Bedrock ping also prints the reason AWS gave, and a failed
   Gemini ping over the API key the reason Google gave.
4. Runs one short demo consensus (one round, low effort) and prints the verdict and the
   voices that answered. `--no-demo` skips it.
5. Prints the install line for your host, or a short table when it cannot tell the host.
   Run from a git checkout, the lines name that checkout's own path.

Run it again any time: a second run changes nothing and says so. When Deliberation was used
here before (a config file or saved sessions exist), the output is shorter and the demo is
skipped unless you pass `--demo`.

| Flag | Effect |
|------|--------|
| `--yes` | Apply config changes without asking |
| `--no-demo`, `--demo` | Skip the demo consensus, or run it on a machine that was set up before |
| `--gemini` | Seat Gemini 4 Carbon over your Gemini API key (`GEMINI_API_KEY`), next to the GPT panel or on its own |
| `--bedrock` | Run GPT models on Amazon Bedrock. Uses the Bedrock API key when it is set, your AWS credentials otherwise |
| `--aws-profile NAME` | The AWS CLI profile whose credentials sign the requests. Implies `--bedrock` and AWS credentials |
| `--aws-region REGION` | The Region of the Bedrock endpoint. Implies `--bedrock` |

To check every configured model later (model records included, with time against timeout and
tokens in and out), run `/deliberation:ping-models` in Claude Code or call the `ping-models`
MCP tool. It sends one short billed call per model, plus one retry on a transient error.

## OpenRouter config

OpenRouter models are declared in `~/.config/deliberation/config.json` - the canonical
XDG path (Windows: `%APPDATA%\deliberation\config.json`). You can override the path
with `DELIBERATION_CONFIG`. The file is the live single source of
truth: changes to `models`, `routing`, or the `providers.openrouter` block hot-reload
without restarting Claude Code. Toggling a built-in provider (codex / gemini / grok)
still requires `/setup`.

### One-key quickstart

You do not need a config file to use OpenRouter. Set the key and start the server:

```bash
export OPENROUTER_API_KEY=sk-or-v1-...
```

With the key set and no OpenRouter record in `models` (or no `config.json` at all),
Deliberation uses a built-in panel of three models from three vendors:
`z-ai/glm-5.3-flashx` (the default for a bare `ask-openrouter` call),
`openai/gpt-6.1-sol` and `google/gemini-3.8-flash`. All three take part in `ask-all` and
`consensus`. `openrouter-list` marks them `builtin: true`.

- Add any OpenRouter record under `models` and your records replace the built-in panel
  (the two sets are not merged).
- Local `ollama` / `lmstudio` records and `codex` records keep the panel but come first in
  `ask-all`, so they use `routing.maxFanout` slots (default 3) before it; raise `maxFanout`
  to keep all three.
- Set `providers.openrouter.enabled: false` to turn OpenRouter off.
- `init` (and `/setup`, which runs it first) writes `providers.openrouter.enabled: true` when
  the key is set and no logged-in `codex` is found. With `codex` it writes the GPT panel and
  `providers.openrouter.enabled: false`. An older starter file from `/setup` has
  `enabled: false`; init keeps that choice and tells you, so set it to `true` yourself to use
  the panel with that file.

Details: [TECHNICAL.md - Built-in panel](TECHNICAL.md#built-in-panel-key-only).

The config sections: `providers` (transport / connection per provider),
`models` (named model records keyed by id), `routing` (fan-out policy),
`consensus` (`arbiter` = who synthesizes the verdict; optional `blindVote` for a blind
arbiter pre-vote), `sessions` (opt-in run persistence; default off - see
[Session persistence](#session-persistence)), `debug` (opt-in debug log; default off),
`orientation` (repo bundle for file-blind providers; default on), and `dashboard`
(opt-in run journal and local browser view; default off - see [Dashboard](#dashboard)).
The `$schema` key gives editors validation and autocomplete - VS Code needs no extension.

Minimal example:

```json
{
  "$schema": "https://raw.githubusercontent.com/antonbabenko/deliberation/master/config/config.schema.json",
  "version": 1,
  "providers": {
    "defaults": { "timeout": 600000 },
    "codex":  { "enabled": true, "model": "gpt-6.3-astra", "reasoningEffort": "high" },
    "gemini": { "enabled": true, "transport": "auto", "apiModel": "gemini-flash-latest", "model": "auto-gemini-3" },
    "grok":   { "enabled": true, "apiKeyEnv": "XAI_API_KEY", "model": "grok-4.6", "reasoningEffort": "high" },
    "openrouter": {
      "enabled": true,
      "apiKeyEnv": "OPENROUTER_API_KEY",
      "apiBase": "https://openrouter.ai/api/v1",
      "defaultModel": "openai/gpt-4.1-mini",
      "defaults": { "reasoningEffort": "medium" }
    },
    "ollama": { "enabled": true, "apiBase": "http://localhost:11434/v1" },
    "lmstudio": { "enabled": true, "apiBase": "http://localhost:1234/v1" }
  },
  "models": {
    "gpt-4-or": {
      "provider": "openrouter",
      "model": "openai/gpt-4.1",
      "askAll": true,
      "consensus": false
    },
    "claude-arb": {
      "provider": "openrouter",
      "model": "anthropic/claude-haiku-4-5",
      "askAll": true,
      "consensus": true,
      "reasoningEffort": "high"
    },
    "local-llama": {
      "provider": "ollama",
      "model": "llama3.3:70b",
      "askAll": true,
      "consensus": false
    }
  },
  "routing": { "maxFanout": 3 },
  "consensus": { "arbiter": { "model": "claude-arb" }, "blindVote": true, "maxRounds": 5, "maxWallMs": 1800000 },
  "sessions": { "persist": false, "maxRecords": 200, "maxAgeDays": 30 },
  "debug": { "enabled": false },
  "dashboard": { "enabled": false }
}
```

`providers.<name>.enabled: false` turns that provider off everywhere: fan-out tools skip it,
and a tool that names it (`ask-grok`, `ask-one`, the standalone `grok` bridge, and so on)
returns `errorKind: "disabled"` without calling it. The error names the key and config file
to change. The flag is read on every call, so no restart is needed. `openrouter-list` still
answers, since it calls no model.

`debug.enabled` (default `false`) appends one JSON line per provider call and per consensus
round to `<XDG cache>/deliberation/debug.jsonl` (override with `debug.path` or
`DELIBERATION_DEBUG_LOG`): latency, reasoning effort, HTTP token usage, and voting/approval
outcomes - never prompts, responses, or issue text. Useful for debugging slow runs.

`debug.problems.enabled` (default `false`, independent of `debug.enabled`) appends one JSON
line per attachment a voice did not receive and per failed provider call to
`<XDG cache>/deliberation/problems.jsonl` (override with `debug.problems.path` or
`DELIBERATION_PROBLEMS_LOG`). Each line names the tool, provider, model and either the file
path with the reason it was skipped, or the error kind and code (no error text, which can
echo the prompt). Watch it to catch failures a session did not report:

```json
"debug": { "problems": { "enabled": true } }
```

### Local providers (Ollama & LM Studio)

Deliberation supports local model inference through Ollama and LM Studio
via their OpenAI-compatible HTTP APIs:

- **Ollama**: Configured via `providers.ollama`
  (default endpoint `http://localhost:11434/v1`).
- **LM Studio**: Configured via `providers.lmstudio`
  (default endpoint `http://localhost:1234/v1`).

Both local providers default to keyless (no `Authorization` header). If
your local or remote instance requires authentication, set `apiKeyEnv` on
the provider block. Note that `apiBase` for both providers is read once
at server startup; changing it requires restarting Deliberation.

Declare models in `models` targeting `provider: "ollama"` or
`provider: "lmstudio"`:

```json
"models": {
  "my-ollama": {
    "provider": "ollama",
    "model": "llama3.3:70b",
    "askAll": true,
    "consensus": true
  }
}
```

### Amazon Bedrock

Deliberation calls models on Amazon Bedrock through Bedrock's OpenAI-compatible Chat
Completions endpoint, configured via `providers.bedrock`. The default endpoint is
`https://bedrock-runtime.<region>.amazonaws.com/openai/v1`, where the region comes from
`providers.bedrock.region`, then `AWS_REGION`, then `AWS_DEFAULT_REGION`, then `us-east-1`.
Set `apiBase` to pin another endpoint. Like the local providers, both are read once at server
startup. Your records' model and inference profile IDs must be available in that region.

Authentication is one of two, chosen with `providers.bedrock.auth`:

- **`"api-key"`** (default): a Bedrock API key in `AWS_BEARER_TOKEN_BEDROCK` (override the
  variable name with `apiKeyEnv`). Either a long-term key from the Bedrock console or a
  short-term key from `aws-bedrock-token-generator` works. A short-term key expires after at
  most 12 hours and works only in the Region it was made in, so restart the server with a
  fresh one. Without the key, Bedrock is skipped like any other unavailable provider.
- **`"aws"`**: the AWS credentials you already have. Each request is signed with Signature
  Version 4; no Bedrock API key is needed, and one that is set is not sent. Credentials come
  from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (and `AWS_SESSION_TOKEN`) in the server
  environment, or from the AWS CLI (`aws configure export-credentials`), which covers named
  profiles, IAM Identity Center (SSO) logins and assumed roles. `providers.bedrock.profile`
  names the CLI profile and always goes through the CLI. Credentials stay in memory, are
  read again five minutes before they expire, and are never written or logged. When an SSO
  session has ended, the call fails with `errorKind: "auth"` and the CLI's own message; run
  `aws sso login` and ask again, with no restart.

`auth`, `region` and `profile` are read once at server startup, like `apiBase`. With
`auth: "aws"`, a custom `apiBase` must be `https` unless it is on this machine: the endpoint
receives the request signature and, for temporary credentials, the session token.

```json
"providers": {
  "bedrock": { "enabled": true, "auth": "aws", "region": "us-east-2", "profile": "work" }
}
```

Declare models with `provider: "bedrock"` and a Bedrock model ID. Models that do not support
on-demand throughput need an inference profile ID instead (the model ID with a `us.`, `eu.`,
`global.` or similar prefix):

```json
"models": {
  "gpt-bedrock": {
    "provider": "bedrock",
    "model": "openai.gpt-oss-120b-1:0",
    "reasoningEffort": "high",
    "askAll": true,
    "consensus": true
  },
  "ergo-bedrock": {
    "provider": "bedrock",
    "model": "global.amazon.ergo-1.0",
    "reasoningEffort": "medium",
    "maxTokens": 16384,
    "askAll": true,
    "consensus": true
  }
}
```

Values every Bedrock record should share go in `providers.bedrock.defaults`:
`reasoningEffort`, `consensusReasoningEffort`, `temperature`, `maxTokens` and `timeout`. A
record's own field still wins, and so does a value passed in the call. There is no `preset`
(that is an OpenRouter feature). Like `region`, the block is read at server startup:

```json
"providers": {
  "bedrock": {
    "region": "eu-west-1",
    "defaults": { "reasoningEffort": "high", "maxTokens": 16384 }
  }
}
```

Amazon Ergo-1.0 runs only through cross-Region inference profiles: `global.amazon.ergo-1.0`
from most commercial Regions, or `us.amazon.ergo-1.0` from the US Regions. The base ID
`amazon.ergo-1.0` fails with `400`. Ergo always reasons and takes `reasoningEffort` `low`,
`medium`, `high`, `xhigh` or `max`; `none` omits the field, so the model uses its own default.
Ergo spends part of its output on reasoning, so give it `maxTokens` of at least 8192 (sent as
`max_completion_tokens`); with too small a limit the answer comes back empty and the call fails
naming `finish_reason: length`. At `reasoningEffort: high` and above, a large review prompt
(a long diff or several files) can take Ergo 40,000 to 65,000 tokens of reasoning before it
writes anything, so a 65536 limit can fail with no answer; the failed call still logs its token
counts in the debug log. The model card lists a maximum output of 131,072 tokens. Raise
`maxTokens` toward that, or lower `reasoningEffort` (or `consensusReasoningEffort` for
consensus runs). Each request reserves its full `maxTokens` against your account's Bedrock
quota, so do not set it far above what a review needs. The IAM identity
behind the key or the credentials needs `bedrock:InvokeModel` on the inference profile. See the
[Ergo-1.0 model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-ergo-1-0.html).

#### GPT without the Codex CLI

Someone with an AWS account and no Codex CLI or ChatGPT login gets the same two GPT voices
as the [Codex panel](#more-gpt-voices-on-one-codex-login) through Bedrock:

```bash
npx -y @antonbabenko/deliberation-mcp init --bedrock
# or name the AWS CLI profile and the Region
npx -y @antonbabenko/deliberation-mcp init --aws-profile work --aws-region us-east-2
```

On a machine with no config file, init writes this panel, pings both voices and runs the
demo on them:

```json
{
  "providers": {
    "bedrock": { "enabled": true, "auth": "aws", "region": "us-east-2", "profile": "work" },
    "codex": { "enabled": false }
  },
  "models": {
    "astra": { "provider": "bedrock", "model": "global.openai.gpt-6.3-astra", "reasoningEffort": "high", "consensusReasoningEffort": "high", "maxTokens": 32768, "askAll": true, "consensus": true },
    "sol": { "provider": "bedrock", "model": "global.openai.gpt-6.2-sol", "reasoningEffort": "high", "consensusReasoningEffort": "high", "maxTokens": 32768, "askAll": true, "consensus": true }
  }
}
```

- **Voices.** `panel`, `ask-all`, `consensus` and `ask-one` name them `bedrock:astra` and
  `bedrock:sol`.
- **`ask-gpt`.** When codex is turned off in config or not installed, `ask-gpt` (and
  `/ask-gpt`) is answered by the first Bedrock record that names an OpenAI model, here
  `bedrock:astra`. The result's `provider` field says which voice answered. A codex that is
  installed and only lacks a login keeps the call and starts its device login.
- **Advisory only.** A Bedrock voice sees the prompt and the attached files. It does not
  read the repository on its own as `codex exec` does, so attach the files a review is about.
- **Model IDs.** Both records name cross-Region inference profiles; on this endpoint GPT-6.2
  runs only through them.
  `global.openai.gpt-*` may process a request in any Region worldwide.
  `us.openai.gpt-*` keeps it inside the US geography and answers only on an endpoint
  in a US or Canada Region; change the two `model` values and `region` when the data must
  stay there.
- **Effort.** `low`, `medium`, `high`, `xhigh` or `max`. `none` omits the field, so the model
  uses its own default (`medium`).
- **`maxTokens`.** Reasoning counts toward the limit, and Bedrock holds the whole limit
  against the account's token quota while a request runs. 32768 leaves room for a `high`
  review; the models take up to 128000.
- **Access.** The IAM identity needs `bedrock:InvokeModel` on the two inference profiles.
  The models are AWS Marketplace products, and the account needs an agreement for each. In
  an account without one, AWS can answer the first call and deny the next with
  `403 Model access is denied ... Your AWS Marketplace subscription for this model cannot be
  completed`, so the pings can pass and the demo fail a second later. init prints what AWS
  answered for a failed ping and for a failed demo call. Someone allowed to subscribe (in an
  AWS Organization often only the management account) has to accept the model's offer; the
  account's state is `agreementAvailability` in Bedrock's `GetFoundationModelAvailability`.
  A denial that reads `This offer is not available to accept in this country, or it is not
  targeted to the caller account` is not a permission problem. The
  [AWS terms for the OpenAI models](https://aws.amazon.com/legal/bedrock/third-party-models/)
  limit them to the countries on
  [OpenAI's list](https://help.openai.com/en/articles/5347006-openai-api-supported-countries-and-territories).
  AWS does not document which address of the account it checks, so that question goes to
  AWS Support.
- **Cost.** Every call is billed per token to the AWS account, at the prices on the
  [Bedrock pricing page](https://aws.amazon.com/bedrock/pricing/). A ChatGPT plan does not
  cover it.
- **Check.** `doctor` shows the auth mode and the voice `ask-gpt` goes to.
- **An existing config.** `--bedrock` makes `providers.bedrock` match the connection it has
  just checked: `enabled: true`, and `auth`, `region` and `profile` as the flags and your
  credentials give them. A value it changes is shown as `old -> new`, a saved
  `enabled: false` included. It adds the two records when the file has no Bedrock record of
  an OpenAI model; an id already in use (the Codex panel's `sol`) is left alone and the record
  goes in as `sol-bedrock`. It turns codex off only when codex is not on the machine and the
  file has no `providers.codex.enabled`. As with every change to an existing file, init
  shows the diff and asks, or applies it with `--yes`.
- **When it cannot work.** If the credentials cannot be resolved, or no GPT record can be
  added, init says why, writes nothing, pings nothing and exits with 1, even when another
  provider was found.

### Custom proxies & migration note

> [!IMPORTANT]
> **Migration note (v3.31.0+):** Previously, any model record with a custom
> `apiBase` received `OPENROUTER_API_KEY`. Starting with v3.31.0, records
> with a custom `apiBase` default to keyless. Authenticated proxies must set
> `models.<id>.apiKeyEnv` to the name of the environment variable containing
> their key. Keyless proxies leave it unset.
>
> Note: Per-record `apiBase` and `apiKeyEnv` are honored ONLY by the standalone
> OpenRouter bridge (e.g. `/ask-openrouter`); the unified Deliberation server
> ignores them.



### OpenRouter Presets

You can specify OpenRouter presets by ID (e.g. `cheapest-first` or `@preset/cheapest-first`). OpenRouter presets bundle provider routing preferences (such as sorting available provider endpoints by price, allowing fallbacks, and denying data collection), system prompts, or sampling parameters.

Specify presets in `config.json` at provider or model level:
- **Global provider default**: `providers.openrouter.preset` or `providers.openrouter.defaults.preset`:
  ```json
  "providers": {
    "openrouter": {
      "preset": "cheapest-first"
    }
  }
  ```
- **Per-model alias**: `models.<id>.preset`:
  ```json
  "models": {
    "cheapest": {
      "provider": "openrouter",
      "preset": "cheapest-first"
    },
    "fast-gpt": {
      "provider": "openrouter",
      "model": "openai/gpt-4o",
      "preset": "cheapest-first"
    }
  }
  ```
  A model record can specify `preset` alone (the preset determines or routes the model), or pair `preset` with an explicit `model` (OpenRouter applies the preset's provider routing and parameter preferences to that specific model).
- **Per-call override**: Pass `preset: "preset-id"` to `ask-openrouter`, `ask-one`, or `consensus`.

**Why use presets?**
- **Save cost**: Enforce provider routing preferences like `"sort": { "by": "price" }` to dynamically route requests to the lowest-priced provider host for a model, reducing inference spend while maintaining reliability with automated fallbacks (`"allow_fallbacks": true`).
- **Privacy & Compliance**: Enforce policies like `"data_collection": "deny"` across all queries upstream.
- **Provider failover**: Preconfigure fallback cascades in OpenRouter without modifying local client configs.

Browse model slugs at [openrouter.ai/models](https://openrouter.ai/models?input_modalities=text);
the `model` field takes any slug listed there. An OpenRouter record's `provider` is
`"openrouter"`. Gemini and Grok are set under `providers`; GPT is set under
`providers.codex`, with [more GPT voices](#more-gpt-voices-on-one-codex-login) as records.

### Claude reviewer

Claude is off by default. Sign in to Claude Code on the machine running the MCP
server. Reviews use your own Claude Code login and count against your Claude usage.
To enable the voice, merge this block into `~/.config/deliberation/config.json`
and restart the server. Keep any other providers you already use.

```json
{
  "version": 1,
  "providers": {
    "claude": {
      "enabled": true,
      "model": "claude-opus-5-6",
      "effort": "high",
      "timeoutMs": 900000,
      "bin": "claude"
    }
  }
}
```

Only `providers.claude.enabled` needs to change. The example shows the defaults for
the other fields. If your file already names another `model`, such as `claude-fable-5-2`,
which setup wrote before version 4.16.0, that one is used: change it or delete the line. Set `providers.claude.bin` to the trusted executable's full path
if it is outside PATH. Check `doctor` and `panel` for the model or a missing CLI.

Claude is a read-only, file-blind reviewer. Each call starts in a new empty
temporary directory with no tools, no MCP servers and no session persistence.
Pass the files to review in `consensus-step` at `init` with `cwd` and `files`.
Deliberation sends their contents inline. The usual orientation bundle can also
include repo instructions such as `CLAUDE.md`. Set `orientation.enabled` to
`false` to omit that bundle. Use `voices: ["claude"]` to select just this reviewer.

### Gemini: API key (default) or agy (opt-in)

Gemini's default path is a Google AI Studio API key. Get one at
https://aistudio.google.com/apikey and export it before you start your host:

```bash
export GEMINI_API_KEY=...
```

With a key set, advisory Gemini calls go to the Gemini API's chat endpoint
(`https://generativelanguage.googleapis.com/v1beta/openai/`). Consensus peer reviews add a JSON
schema to the request (`response_format`), so Gemini answers in JSON. No `agy` install or login is
needed for those calls, and the key is never passed to `agy`.

```json
"gemini": { "enabled": true, "transport": "auto", "apiModel": "gemini-flash-latest" }
```

- `apiModel` is a Gemini API model id, not an agy id. The default `gemini-flash-latest` is
  Google's documented alias for the latest Flash release (Google emails two weeks before it
  moves); pin a fixed id such as `gemini-3.8-flash` to stop it moving. List the ids your key
  can use:
  `curl -s "https://generativelanguage.googleapis.com/v1beta/models" -H "x-goog-api-key: $GEMINI_API_KEY"`.
- `transport` picks the path: `auto` (default) uses the API when `GEMINI_API_KEY` is set and
  `agy` otherwise; `api` always uses the API and never runs `agy`, not even for
  `workspace-write` (Gemini shows as unavailable without a key); `agy` always uses the
  Antigravity CLI.
- `GOOGLE_API_KEY` is read only with `transport: "api"`. It does not switch `auto`, because it
  is often a key for another Google API, and an agy setup that happens to export one keeps
  working. `GEMINI_API_KEY` wins when both are set.
- Implementation (`workspace-write`) calls run on `agy` under `auto` and `agy`, since only a
  local CLI can edit your files.
- On the API path Gemini cannot read your workspace, so `/ask-all` and `/consensus` attach the
  orientation bundle to it, as they do for the other file-blind providers (Grok, OpenRouter,
  Bedrock, Ollama, LM Studio).
- Reasoning effort on the API path is sent as `reasoning_effort`. Consensus reviews use
  `consensusReasoningEffort` under `providers.gemini`, then under `providers.defaults`, then
  `reasoningEffort` in the same order. The model decides which levels work: see its page at
  Google. Thinking cannot be turned off on Gemini 3 and later models.

#### Gemini as a voice

`init` seats no Gemini voice next to a GPT panel on its own. Ask for it:

```bash
export GEMINI_API_KEY=...
npx -y @antonbabenko/deliberation-mcp init --gemini
```

It writes this block and leaves the rest of the panel as it is, so with a logged-in `codex`
the panel is the two GPT voices plus `gemini`, and without one it is `gemini` alone:

```json
"gemini": { "enabled": true, "transport": "api", "apiModel": "gemini-4-carbon" }
```

- **Why `api`.** `agy` never runs, whatever is installed. If the host starts without the key
  in its environment, the voice shows as unavailable; under `auto` it would go through `agy`.
  The voice is advisory only.
- **Effort.** Gemini 4 Carbon takes `low`, `medium` and `high` and thinks at `medium` by default,
  so none is written. Set `"consensusReasoningEffort": "high"` in this block to raise it for all
  Gemini reviews, then restart or reconnect the MCP server. One small diff reviewed at both levels (2026-12-17): the same three bugs
  found, 21 s and $0.04 at `medium`, 163 s and $0.38 at `high`. Thinking cannot be turned off.
- **Cost.** Every call is billed per token to the Google project of the key, at the prices on
  the [Gemini API pricing page](https://ai.google.dev/gemini-api/docs/pricing); thinking
  tokens are billed as output. The model is not on the free tier, so a key from a project
  without billing fails the ping, and init prints what Google answered.
- **The key.** The server reads `GEMINI_API_KEY` from the environment its host starts it
  with. Export it in your shell profile and restart the host; the value is never written to
  the config and never printed.
- **An existing config.** `--gemini` sets `enabled` and `transport` (a value that changes is
  shown as `old -> new`) and adds `apiModel` when there is none. An `apiModel` that you
  set is kept, so a setup from before that names `gemini-4-neon` stays on it. init shows the diff and asks, or applies it with `--yes`.
- **Without a key.** init says so, writes nothing, pings nothing and exits with 1.
- **Check.** A server that was already running keeps the path it started with, so a session
  opened before the change still runs Gemini through `agy` where that is installed. Restart
  the host, then run `doctor`: it says `Gemini API key set`, or warns that the saved
  transport is not the one this server started with.

**agy is opt-in.** You need it only for implementation calls, or when you choose
`transport: "agy"`. With no key set, Gemini also falls back to it so an existing agy setup keeps
working. Before you use it, read the [Antigravity terms](https://antigravity.google/terms).
Section 6 lists "Using third party software, tools, or services to access the Service (e.g.
using OpenClaw with Antigravity OAuth)" as a breach that "may be grounds for suspension or
termination of your Antigravity and/or Gemini CLI accounts". Deliberation drives `agy` as
third-party software.

`providers.gemini.model` (the agy path) and `providers.grok.model` pin those two providers without
touching their own config files. Precedence for both: per-call `model` argument, then
this key, then the env var (`GEMINI_DEFAULT_MODEL` / `GROK_DEFAULT_MODEL`), then the
built-in default. Both are read once at MCP start, so changing them needs a restart.

`providers.grok.reasoningEffort` (`low` / `medium` / `high` / `none`) sets how hard Grok
reasons, on the same ladder: per-call `reasoning_effort`, then this key, then
`GROK_REASONING_EFFORT`, then `high`. `none` omits the field entirely so the model uses
its own default. Unlike the model pin this one is read per call, so it picks up an edit
without a restart. You can also decouple reasoning effort between standalone questions and consensus debates: `consensusReasoningEffort` (`low` / `medium` / `high` / `none`) can be configured under `providers.grok.consensusReasoningEffort` (as well as `providers.codex.consensusReasoningEffort`, `providers.gemini.consensusReasoningEffort` on the API path, `providers.defaults.consensusReasoningEffort`, and `providers.openrouter.defaults.consensusReasoningEffort`). During `/consensus` and `consensus-step`, consensus reasoning effort is used; during `/ask-all` and standalone ask tools, standard `reasoningEffort` applies. On the agy path Gemini has no equivalent key - agy fuses reasoning effort into the
model id itself (`gemini-3.6-flash-high` vs `gemini-3.6-flash-low`), so you change it by
changing `providers.gemini.model`.

For Gemini on the agy path, run `agy models` to see the catalog on your machine - ids fuse family and
reasoning effort (`gemini-3.6-flash-high`); a bare family is rejected with `requires
--effort`. The shipped default is the portable `auto-gemini-3` router alias, because a
concrete id that does not exist locally fails every call. On agy 1.1.x that alias is
not in the catalog either; agy rejects it with `invalid model selection`, and the bridge
then retries the call without the pin (agy uses `~/.gemini/settings.json`), prints one
stderr warning per process, and reports the run as `pinDropped` / `model:
"agy-settings-default"`. Only that shipped alias falls back: a concrete id you pin that
agy does not know fails as `model-not-allowed` with agy's catalog in the message. **Pin a
concrete id if you have one:** the alias routes server-side and agy's catalog also carries Claude and
GPT-OSS entries, so a routed call can seat a non-Gemini model in the Gemini slot and
quietly cost you the cross-model independence that `/ask-all` and `/consensus` rely on.

Before requesting sign-off, call `doctor` with `{"cwd":"/absolute/path/to/project"}`.
In `signoff`, check the remote, branch and commit, allowed key count, available
check names and main and fresh reviewers. Fix a missing remote HEAD with the
printed command. A missing checks file is fine for manual checks. Keep the
signing key outside `~/.ssh` and out of the SSH agent. Doctor checks software
key protection without asking for a passphrase.

The Claude command runs an advisory review by default. Ask for a sign-off by name, for
example "sign off this plan", and choose reviewers that support structured JSON. Direct
`consensus-step` calls also default to advisory. In an advisory run Codex and Gemini through `agy`
can read your live project folder, including files Git ignores such as `.env`. A sign-off runs
them in a temporary [snapshot](PRIVACY.md), which does not block access to other files. To request sign-off, pass `mode: "signoff"` on `init`. The server
stores [reviewed file bytes and follow-up records](PRIVACY.md) locally even when sessions are off.
Budget one extra call per initial reviewer on each sign-off run. After round 1,
compare their independent decision lines with the host's question. The report
shows the full comparison and any failed passes under **Independent framing**.
Every final panel approver needs a valid round-1 frame for sign-off, except a fresh reviewer whose history-free pass on the final version approved.
Set `consensus.qualifyQuorum` in `config.json` to require distinct known approving models
(default and minimum 1). Only the config file sets this threshold. Model aliases count once.

[Enrol a hardware key or a passphrase-protected Ed25519 key](docs/dev/signing.md)
to sign the scope and, after convergence, accept any unverified claims.
Verify fetch URLs with `git remote -v`. In your user config, set
`consensus.policyRemote` to one name such as `"fork"` or an ordered list.
Deliberation selects the first name present in each checkout. With no match,
it selects the sole remote or reports `policy-remote-ambiguous` for several.
If the selected remote lacks HEAD, run `git remote set-head <remote> -a`.

For example, to prefer `fork` over `origin` and share signer keys across
repositories that lack `.github/consensus/allowed_signers`, use

```json
{
  "consensus": {
    "policyRemote": ["fork", "origin"],
    "signersFallback": { "repo": "/home/me/trusted-keys", "remote": "origin" }
  }
}
```

Omit `signersFallback` unless you trust those keys to authorize commands
across repositories. Use an absolute checkout path and verify the named
remote and its HEAD there too. An existing signer file, even an empty one,
takes precedence. Only the review repository supplies `.github/consensus/checks.json`.
Inspect `policy` and any `signersPolicy` at init. Restart if either changes.

Set `consensus.signingKey` if your key is elsewhere than
`~/.deliberation-signing/deliberation_sk`. Keep software keys outside `~/.ssh`
and out of SSH agents. Inspect each payload and run the printed command in
your own terminal. You can also start the [signing window](docs/dev/signing.md#signing-window)
yourself with `node scripts/attest.js watch`. Pass `--popup` to sign in one desktop
window ([its limits](docs/dev/signing.md#signing-window)) and `--key <path>` for a custom key.
Never share the passphrase with the host. The host submits
your signature and GitHub handle with `confirm_scope` or `accept_unverified`.
Check the original request, decision class and sorted paths when signing scope.
For manual evidence, check the reviewed tree as well as the plan and material hashes.
See [replaying a sign-off record](docs/dev/signoff-invariants.md#replay) to verify the result locally.
Sign again if you agree to a changed path list or lineage.
For [pull request certification](docs/dev/signing.md#certify-a-pull-request),
authenticate `gh` as a maintainer and enrol the key on the PR's base branch.
Only the maintainer signs and publishes a certification.

Set `"freshVoice": "gemini"` inside `consensus` to choose the final reviewer.
Omit it or use `null` to prefer a different vendor from the main panel.
The fresh reviewer receives your request, frame, plan and material even when
outside the main panel. On `await_fresh`, print the progress line and call
`dispatch_fresh` with the same session id and working directory. Check for
`await_adjudication` again. The server can reopen a review for fresh findings
or unresolved points from this user's [local registry](TECHNICAL.md#sign-off-lineage-and-attempts).
This includes interrupted attempts. Evidence updates can reopen adjudication.
Read **Not signed off because** for the next actions and open `summaryPath`
for the private run summary. It updates as you supply evidence.
When `init` returns `followUpOf`, repeat it with `continue: true` to use the
earlier findings or `continue: false` for a fresh start. Use the new session id.
Either way the final review still checks outstanding findings.
On follow-ups with `carry` or `continue: true`, include the original providers and models to confirm
rulings and answers. Check for conditions, risks and needs even after rewording
the decision. Pass a token across projects only to share findings deliberately.
After the joined panel approves, repeat `dispatch_fresh` on `await_fresh`.
A second objection ends the run unresolved.
If the call fails or the reply is invalid, the run ends unresolved. Read
`freshPass.excerpt` or `freshFailure.excerpt` for the reply or error diagnostic.

For example, start a review with the following `consensus-step` arguments.

```json
{
  "action": "init", "mode": "signoff", "prompt": "Add a read replica before switching traffic.",
  "userRequest": "Is it safe to switch traffic to the new replica?",
  "decision": "Can we switch traffic?", "bar": "Block if replication lag can lose writes.",
  "outOfScope": "Cost", "requiredChecks": ["Verify replication lag", "Rehearse failback"],
  "decisionClass": "infrastructure", "frameConfirmed": false
}
```

Pass the user's own message unedited as `userRequest` (up to 8,000 characters).
For infrastructure, security and data decisions, show the owner the decision, bar,
exclusions and checks first. Set `frameConfirmed` to true only for explicit confirmation.
The engine records this as host-reported. Agreement can converge in every class.
After convergence, call `run_checks` with the original loop id. Use `check:<id>`
for [commands defined at the selected policy commit](TECHNICAL.md#required-checks-and-completion-evidence).
Inspect each returned command and tree. Sign the printed request yourself
only if you trust the code with your permissions. The temporary export links
local `node_modules` when present. The host repeats `run_checks` with your
signature path and principal per command. Restart on `stale-policy`. For each manual check above, supply evidence
through `attest_check`, inspect and sign the payload in your own terminal, then
have the host repeat `attest_check` with the check, signature path and principal.
Renew both kinds of evidence after a plan revision. Start a new review if
the material changes after convergence. Check `signedOff`, `checks` and `missing` on the latest result.
Use `unknown: <why>` for an unknown check. This limits
confidence to low, as does any checklist item no approving voice checked.
Sign-off defaults to `signoff-reviewer`. Include that key if you restrict a model's
`experts` list and want it on the default panel. Each reviewer must acknowledge
rulings on the final plan and material. A duplicate risk needs a separate
acknowledgement from the reviewer who raised it.

For structured consensus reviews, use a Codex CLI whose `codex exec --help` lists
`--output-schema`. The server checks once per process. If the flag is missing, `doctor`
reports that Codex uses text. Restart the server after updating the CLI.

Claude always uses the review JSON schema. Gemini uses JSON on the API transport and text on `agy`. For Grok, OpenRouter, LM Studio,
Ollama and Bedrock, first check that the model accepts a strict JSON schema. Set
`providers.<name>.structuredReplies` to `true` and restart the server to enable it for
that provider. The default is `false`. A model record can override either value, for example
`{ "provider": "ollama", "model": "local-reviewer", "consensus": true, "structuredReplies": true }`
under `models.reviewer`. A malformed structured reply blocks agreement. A text approval
can converge with low confidence in advisory mode only.

Codex takes `providers.codex.model` and `providers.codex.reasoningEffort`
(`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`/`ultra`). They become `codex exec --model <id>` and
`-c model_reasoning_effort="<value>"`, so they win over `~/.codex/config.toml`. Leave
either one out and codex uses its own setting from that file. Not every model accepts every
effort, and a value the model or your codex version rejects fails the GPT call rather than
falling back. A malformed value is ignored with one stderr warning at startup. The model pin is read once at MCP
startup; reasoning effort can also be overridden per call or tuned for debates via `consensusReasoningEffort`.

```json
"codex": { "enabled": true, "model": "gpt-6.3-astra", "reasoningEffort": "high" }
```

Pin both. An unpinned call runs the CLI's own default model at that model's default effort,
which `codex` sets to `low` for its current models, and both change when the CLI updates.
`gpt-6.3-astra` is in the Codex CLI's model catalog from version 0.177.3 (`codex debug models`
lists the ids your login offers); update an older CLI with `codex update`.

### More GPT voices on one Codex login

A model record with `provider: "codex"` is one more GPT voice. It runs through the same
`codex exec` and the same login as the built-in `codex` voice, on its own model and effort.
`panel`, `ask-all`, `consensus` and `ask-one` name it `codex:<record id>`.

```json
{
  "providers": {
    "codex": { "enabled": true, "model": "gpt-6.3-astra", "reasoningEffort": "high", "consensusReasoningEffort": "high" }
  },
  "models": {
    "sol": { "provider": "codex", "model": "gpt-6.2-sol", "reasoningEffort": "high", "consensusReasoningEffort": "high", "askAll": true, "consensus": true }
  }
}
```

This is the panel that `init`, `/deliberation:setup` and `config/config.default.json` write:
the built-in voice `codex` on `gpt-6.3-astra` and the record `codex:sol` on `gpt-6.2-sol`.
All three turn Gemini, Grok and OpenRouter off, so a key or a CLI login that happens to be on
the machine does not seat a voice. Set `providers.<name>.enabled` to `true` to seat one.

- **`model`** is required and has the same shape as `providers.codex.model`. A record with a
  malformed model or effort, or with a `preset`, is dropped and reported in `doctor`.
- **Effort.** `reasoningEffort` and `consensusReasoningEffort` take the Codex values
  (`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`/`ultra`). A record without one uses
  `providers.codex`, then `providers.defaults`, then `~/.codex/config.toml`. A per-call
  `reasoningEffort` wins over all of them.
- **Other keys.** `askAll`, `consensus`, `experts` and `timeout` work as on any
  record, and a codex record counts toward `routing.maxFanout` in `ask-all` like any other.
  `default: true` names the model of a bare `ask-openrouter` call, so it is ignored, with a
  warning, on any record that is not an OpenRouter one.
  `temperature`, `maxTokens`, `stream`, `apiBase` and `apiKeyEnv` have no `codex exec` option: they are
  ignored with a warning.
- **On and off.** `providers.codex.enabled: false` turns off the built-in voice and every
  record. A record has no `enabled` key: `askAll: false` and `consensus: false` take it out
  of those tools, and removing the record removes the voice. Records hot-reload; the
  `providers.codex` block is read when the server starts.
- **Check.** `doctor` lists the voices with their models and efforts. It compares them with
  the model list the CLI caches in `~/.codex/models_cache.json` and warns about a model or an
  effort that is not there, and about `providers.codex` values saved after the server started
  (restart to apply them). To see the list yourself, run `codex` and type `/model`.
- **Arbiter.** In Claude Code's `/consensus` the host model is the arbiter and one voice
  reviews: a GPT voice picked by how hard the task is (the most capable model for complex
  work, the fast one for routine work), or Gemini when no GPT voice can answer. Ask for
  "all models" and every voice reviews. The `consensus` tool with `consensus.arbiter: "auto"` has no host model: it
  takes the first voice as the arbiter and the rest review, so a two-voice panel has one
  reviewer. Add a third record, or set `consensus.blindVote: true`, when you rely on that
  path.
- **Limits.** Every voice is its own `codex exec` run on the same account, so a panel of two
  uses the plan's limits twice as fast. All GPT voices come from one vendor and share its
  blind spots: a GPT-only panel is a second opinion for a host model from another vendor,
  not a cross-vendor panel on its own.

### Windows: the CLI providers

GPT, Claude and Gemini on the agy path launch a CLI. For Claude, point
`providers.claude.bin` at `claude.exe` if PATH only contains a shell shim.

`npm install -g` on Windows installs `codex.cmd`, a shell shim rather than an executable, and
Node cannot launch one directly. Deliberation resolves the CLI before spawning it - preferring a
real `.exe` on PATH, otherwise running the package's own entry point with Node - so a standard
npm install works with no setup.

If it still cannot find your CLI, name it explicitly:

```json
"env": {
  "CODEX_BIN": "C:\\Path\\To\\codex.exe",
  "AGY_BIN": "C:\\Path\\To\\agy.exe"
}
```

Point them at an **executable**, not at a `.cmd` shim or a `.js` file: a full path is passed
through and spawned as given, with no resolution and no shell. When only a shim can be found, the
call fails naming that shim and the variable to set, instead of reporting the CLI as missing.

### Claude Code on the web (and other capped hosts)

Three things differ in a web container, and the plugin now handles each:

- **The host caps every tool call.** Claude Code on the web exports `MCP_TOOL_TIMEOUT=60000`,
  which kills any MCP call after 60s - far below the provider ceilings below. Claude Code
  applies a per-server `timeout` ahead of that variable, so the plugin manifest declares
  `"timeout": 1800000` (30 min) on every Deliberation server and mirrors it into the server's
  env as `MCP_TOOL_TIMEOUT` (the process inherits the host's 60000 otherwise, and
  Deliberation's own clamp would cancel the override). Nothing to configure. If a `timeout`
  result still names `MCP_TOOL_TIMEOUT=60000`, the install is older than this manifest:
  `claude plugin update deliberation@antonbabenko` and start a new session. Installing by hand
  through `.mcp.json` on a capped host: add the same `"timeout": 1800000` and
  `"env": {"MCP_TOOL_TIMEOUT": "1800000"}` to the server entry. `/deliberation:doctor`
  (or the `doctor` MCP tool) reports the cap the server process sees.
- **Codex needs a credential of its own in the container.** `OPENAI_API_KEY` is never used
  for codex and never reaches the `codex exec` child. A ChatGPT credential (a `codex login` or
  `CODEX_ACCESS_TOKEN`) always wins, and a `CODEX_API_KEY` in the env is then dropped so it
  cannot bill the API instead. Do not copy your laptop's `~/.codex/auth.json` into the
  container: a ChatGPT login's refresh token works once, so when either copy refreshes
  (about every 8 days, or on a 401), the other one fails with `Your access token could not be
  refreshed because your refresh token was already used`. Restoring the same copy from a
  secret at every session start fails the same way. Pick one of these:
  - **ChatGPT Plus / Pro:** nothing to set up beyond turning on device code login in
    ChatGPT's security settings. The first GPT call in a session that has no working login
    starts `codex login --device-auth` and shows its link and one-time code within a second or
    two (`errorKind: "auth"`), each on its own line to copy. `/ask-all`, `/consensus` and
    `/ask-gpt` do this BEFORE they dispatch: they show the link and code, ask you to approve,
    and then run with GPT on the panel. On any other GPT call, approve in the browser and re-run;
    GPT answers from the next call (in `/consensus`, from the next round). A host that shows
    MCP dialogs also gets one, but nothing waits for it - decline there if you did not ask for
    GPT and that login ends at once. The login belongs to that container alone, so it never conflicts with your
    laptop. The environment's network allowlist must reach `auth.openai.com` and
    `chatgpt.com`. To log in ahead of time, or if the agent does not call GPT, run
    `/deliberation:codex-login`: it starts the same login (the `codex-login` tool) and shows the
    link and code without asking GPT anything.
  - **ChatGPT Business / Enterprise:** create a Codex access token and set
    `CODEX_ACCESS_TOKEN` in the environment's variables. It never refreshes (it expires on the
    date the workspace allows, 90 days by default), so the same value works in every session.
  - **Seeded `auth.json` (fallback):** if a setup script must restore `auth.json` from a
    secret, seed it from a login made only for that purpose, never your laptop's:
    `d=$(mktemp -d); CODEX_HOME="$d" codex login --device-auth; jq -c . "$d/auth.json"`, and
    store that output. (Keep `$d`: a bare `CODEX_HOME=...` prefix lasts one command, so a
    later `$CODEX_HOME/auth.json` would be your laptop's own login.)
    It works in every session until the first refresh (about a week after the login). After
    that, re-seed it.
  - **API billing:** export `CODEX_API_KEY`, or run
    `printenv CODEX_API_KEY | codex login --with-api-key` once.

  When a login can no longer refresh (a copied `auth.json`), the same thing happens: the
  first GPT call starts a fresh device login, shows its code, and retries once you approve.
- **No `agy`.** Set `GEMINI_API_KEY` and advisory Gemini calls need no `agy` at all. Without a
  key, the standalone Gemini bridge refuses to start (`CONNECTION_CLOSED` in the host's server
  list); the unified server lists gemini under `panel.unavailable` and the panel runs without it.

### Timeouts

Claude uses `providers.claude.timeoutMs` (900 seconds by default). For the other
providers, including Codex (600 seconds), Gemini (300 seconds), Grok and OpenRouter
(180 seconds each), you can set a shared ceiling in milliseconds.

```json
"providers": {
  "defaults": { "timeout": 600000 }
}
```

Override a single provider with `providers.<name>.timeout` - except OpenRouter, whose
slot is the `defaults` block it already owns (`providers.openrouter.defaults.timeout`).
A pinned model's `models.<id>.timeout` still beats all of it. These are read once at MCP
start, so a change needs a restart; the `models` map keeps hot-reloading.

This covers both paths: the tools on the unified server, and the standalone bridges behind
`/ask-grok`, `/ask-gemini`, and `/ask-openrouter`.

**For calls longer than five minutes**, raise the timeout and check the host cap.
When the effective timeout exceeds 290 seconds, the OpenAI-compatible bridge uses
Node's HTTP client directly to avoid the 300-second limits on waiting for headers
and between chunks. This works with streaming on or off, even if the endpoint
waits until reasoning finishes to send headers.

The Gemini API and OpenRouter stream by default. Streaming lets the bridge receive
partial text and usage as they arrive. The tool still returns one complete answer.

For a proxy that rejects `stream_options.include_usage`, set `providers.openrouter.stream`
to `false`. The equivalent Gemini setting is `providers.gemini.stream` (API only).
Bedrock, Ollama and LM Studio default to `false`. Enable streaming only if the endpoint
supports it with usage reporting. For example, to opt in on one local model, add
`"stream": true` to its `models` record. The model setting overrides the provider.
Restart the MCP server after changing a provider setting.

If a fan-out drops a model at almost exactly 180000 ms, it hit the built-in ceiling -
that is the knob to turn. If it drops at `MCP_TOOL_TIMEOUT - 5000` ms and the message says
`Host MCP_TOOL_TIMEOUT=... caps every MCP tool call`, the host's cap is the knob - raise it
where the host is launched (see above); no config key reaches above it.

A rate-limited call (HTTP 429) is retried once, waiting for the upstream's `Retry-After`
when it sends one. A timeout is deliberately not retried: the call may already have
burned tokens, and a slow-but-good answer should not be thrown away.

`reasoningEffort` (`low` / `medium` / `high`) sets how hard a reasoning model
thinks. Put it on `providers.openrouter.defaults` to cover every model, or on a single
record to override the default for that one. Precedence runs call argument over
per-record override over `defaults`.

`/ask-all` includes records where `askAll !== false`, capped to `routing.maxFanout`.
`/consensus` includes records where `consensus === true`, with no fanout cap (a warning
is emitted when more than 3 models participate). `consensus.arbiter` picks who synthesizes:
a shorthand string (`"auto"` / `"host"` / `"codex"` / `"gemini"` / `"grok"`) or
`{ "model": "<id>" }` naming a record (even an out-of-panel one). `consensus.blindVote`
(boolean, default `false`) runs the arbiter cold in parallel with the panel to reduce
anchoring - concrete-arbiter / non-host mode only. `consensus.maxRounds` (integer, default
`5`, clamped to `50`) caps the multi-round convergence loop used by the `consensus` /
`consensus-step` tools (a per-call `maxRounds` overrides it). `consensus.maxWallMs` (integer
ms, default `1800000` = 30 min) sets the time budget of a loop; when spent, the loop stops
before the next round and returns UNRESOLVED with `stopReason: "budget-exhausted"`. A call
still running when the budget ends is cut and reported as a timeout. The `consensus` tool
counts wall time from its start; `/consensus` (`consensus-step`) counts only the time the
reviewers take, not the time Claude spends between rounds. `consensus.strictFromRound`
(integer, default `3`) is the stop rule of `/consensus`: from that round on, in a reviewer's
second and later structured replies, the run ends as `stopped`, without agreement and with the
blockers open, when no objection left states the failure it causes as `Input: ... Result: ...
Expected: ...`, whatever its category. A sign-off keeps the older test: it stops when no objection
left concerns correctness or security. The rule does not apply to a first verdict, closing
condition, earlier blocker id reference or text reply.
`0` turns the rule off. Implementation tasks always route to Gemini - GPT, Grok, and OpenRouter are advisory-only.

Ask `/consensus` for a fresh reader ("with a fresh reader") and a fresh Claude Opus 5.6
reader with high effort checks the plan or diff before round 1, in a few minutes. It uses
the host model if Opus is unavailable. A follow-up skips it if the earlier run already had one.

After `init`, the command names the models and prints the estimated review time and cost.
Sign-off includes framing and, when available, the fresh pass. The upper estimate
allows two extra rounds and a second fresh pass if review reopens.
Each round shows who is checking the plan, which problems need a decision and what
Claude will fix. The time line separates review time from Claude's time and shows
the estimated time left when available. The final report includes tokens per model.
The estimate comes from earlier calls to the same models, so the first
run after a restart has none unless the debug log is on (`debug.enabled`). To get a price
as well, add the model's list price under `pricing`, in USD per million tokens:

```json
"pricing": {
  "gemini-4-carbon": { "inputPerMTok": 4.00, "outputPerMTok": 20.00 }
}
```

Use the model id that the run reports for the reviewer, and take the prices from the
provider's pricing page: Deliberation ships none and looks none up. GPT through the Codex
CLI reports one token total, so it is listed in tokens even with a price. Claude's own
tokens are not counted; see [TECHNICAL.md - pricing](TECHNICAL.md#pricing).

For the full schema, the `$schema` / VS Code validation story, apiBase override matrix
(vLLM, HuggingFace; Ollama and LM Studio use their own blocks, see
[Local providers](#local-providers-ollama--lm-studio)), file-attachment caps, session model persistence,
consensus cost model, and error kinds, see
[TECHNICAL.md - OpenRouter bridge](TECHNICAL.md#openrouter-bridge).

## Session persistence

Opt-in, **default off**: without it, the session store keeps nothing about an advisory run. Three
things are separate: a [sign-off keeps its own records](PRIVACY.md#what-it-stores-on-your-machine),
the numbers-only run records are on by default, and the dashboard has its own setting. Enable sessions with a `sessions` block in the config:

```json
"sessions": { "persist": true, "maxRecords": 200, "maxAgeDays": 30, "captureText": false }
```

- `persist` (boolean, default `false`) - when true, each `/consensus` run (including the
  host-driven loop, on a terminal converged/unresolved transition) and each `/ask-all` run
  is saved as one JSON file and the tool result includes a `sessionId`. When off, the
  `session-*` tools report "persistence disabled".
- `maxRecords` (default `200`) - keep at most this many newest records; older ones are
  trimmed after each write. Use `-1` for unlimited (never trim by count).
- `maxAgeDays` (default `30`) - delete records older than this. Use `-1` for unlimited
  (never delete by age).
- `captureText` (boolean, default `false`) - when true (and `persist` on), the record also
  stores each provider's raw **response body**. With capture off, records keep the question,
  verdicts, issue summaries and any sign-off plan with its version and hash. Captured bodies are secret-scrubbed (mandatory) plus a best-effort
  email-PII strip; they are plaintext on local disk, and the metrics-only debug log never
  receives body text. Forward-gating: turning it off stops new capture but does not purge
  records already written.

Records live at `<XDG cache>/deliberation/sessions/<id>.json` (macOS/Linux:
`~/.cache/deliberation/sessions`; Windows: `%LOCALAPPDATA%\deliberation\sessions`),
written atomically with mode `0600`. Override the directory with `DELIBERATION_SESSIONS`.
API-key shapes are scrubbed and each opinion/verdict is capped (~100 KB) before writing;
attachment **paths** are stored (scrubbed), never file bodies.

Three MCP tools operate on the store (they appear always but report "disabled" until
`persist` is on): `session-get` (fetch a record), `session-revisit` (re-run a record's
original question with the *current* providers/config and save a linked child record),
and `session-annotate` (append a note to the audit trail). Full details:
[TECHNICAL.md - Session persistence](TECHNICAL.md#session-persistence).

> Distinct from "session model persistence" above, which is OpenRouter multi-turn
> (`threadId`) reuse - unrelated to this on-disk store.

## Dashboard

A local, read-only browser view of Deliberation runs: each `/consensus`, `/ask-all`, and
`/ask-*` run drawn as a state graph while it runs (which state is active, what each
provider was sent and returned, timing, tokens), plus run history, the effective config,
provider health, usage stats, and an analysis (which models agree more than they add,
per-project failures and latency, request size vs timeouts). Opt-in, **default off**, and it needs a browser on the
same machine as the MCP server, so it does not work from Claude Code on the web.

1. Turn on the journal in the config (it hot-reloads, no restart needed):

   ```json
   "dashboard": { "enabled": true }
   ```

   From now on every run writes one file under `<XDG cache>/deliberation/runs/`
   (override with `DELIBERATION_RUNS`). Runs made before this are not recorded; older
   `sessions` records show up as summaries.

2. Start the dashboard. In Claude Code:

   ```text
   /deliberation:dashboard
   ```

   The command runs a bash script, so on Windows it needs Git Bash; without it, use the
   terminal form below. Anywhere else (or from a terminal):

   ```bash
   deliberation-mcp dashboard            # npm package
   node server/mcp/index.js dashboard    # from a checkout
   ```

   It prints `Deliberation dashboard: http://127.0.0.1:7717/?t=<token>` and opens your
   browser. The token is a per-start credential: keep that line to yourself. Running the
   command again while it is up reprints the same URL.

3. Run `/consensus` or `/ask-all` and watch the graph fill in. For `/consensus`, a panel above
   the graph shows the current step with its usual time, a signature you owe with the command to
   copy, each finding with its ruling, and why a run is not signed off. Finding texts need
   `dashboard.capture: "content"`.

Each run records the project it was called from: the git repo of the tool call's `cwd`
(or the MCP server's directory), grouped by its git remote as `org/repo`, so every clone
and worktree of a repo lands in one group, with the checkout dir as the workspace (shown as
`acme/app (/tmp/app-review)`). The Runs tab shows it as a column; its project filter is
a tree where you pick a whole repo or one workspace, and the Analysis tab uses the same
filter.

Restart or stop it:

```text
/deliberation:dashboard restart
```

```bash
bash scripts/commands/dashboard-restart.sh   # stop the running one, start fresh, print the new URL
npm run dashboard:restart                    # the same, from a checkout
deliberation-mcp dashboard --stop            # stop only
```

A restart always prints a new token. `--stop` only signals a process it can prove is the
dashboard (its command line and start time match the pidfile); otherwise it names the pid
and leaves it running (restart exits 3), so a reused pid is never killed.

Options, all in the `dashboard` block:

| Key | Default | Meaning |
|-----|---------|---------|
| `capture` | `"metadata"` | `"metadata"` records states, timings, tokens, verdicts, and error kinds. `"content"` also records prompts, responses, arbiter text, and final reports (secret-scrubbed, capped at ~100 KB each) as plaintext on local disk. |
| `showPII` | `false` | Off: emails, your home path and user name, IP addresses, and 12-digit account ids are masked in everything the browser receives. The journal itself is not rewritten. |
| `port` | `7717` | Local port; `--port N` overrides it for one start. |
| `maxRuns` / `maxAgeDays` | `200` / `30` | Journal retention; `-1` means unlimited. |

Troubleshooting:

- `dashboard is disabled: set dashboard.enabled to true in <path>` - step 1 is missing, or
  the config at that path is not the one you edited.
- `port 7717 is in use; pass --port` - another program holds the port; start with
  `--port <n>`, or set `dashboard.port`.
- `port <n> is in use and did not answer as this dashboard; the pidfile names pid <pid>, possibly an
  older dashboard; ...` - usually a dashboard started before an update is still running. Check
  what that pid is (`ps -p <pid>`); if it is the old dashboard, end it and start again. Otherwise
  start with `--port <n>`.
- `deliberation <version> at <path> has no dashboard; update it: ...` - `/deliberation:dashboard`
  found an install older than the dashboard; update the plugin and run `/reload-plugins`.
- To stop it, run `deliberation-mcp dashboard --stop` (or Ctrl+C in the terminal that runs
  it). `pid <n> from the pidfile was left alone: ...` means that pid is not provably the
  dashboard (for example one started before this version, which recorded no start time):
  check it with `ps -p <n>` and end it yourself if it is.

Security details (loopback bind, Host/Origin checks, token and cookie, redaction) are in
[TECHNICAL.md - Dashboard](TECHNICAL.md#dashboard).

For provider defaults, environment variables, and manual MCP setup, see [TECHNICAL.md](TECHNICAL.md#environment-variables).
