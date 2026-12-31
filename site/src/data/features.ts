// The features page: every major feature and configuration option as sections of
// site-authored HTML. Defaults are read from config/config.default.json at build time, so
// a changed default changes the page and a removed key fails the build. Prose follows
// README.md, SETUP.md, PRIVACY.md and docs/tool-guide.md.
import { loadExperts } from '../lib/experts.ts'
import { REPO_ROOT, at, readRepoJson } from '../lib/repo.ts'

export interface FeatureSection {
  id: string
  title: string
  /** One line for the short list on the home page. */
  brief: string
  html: string
}

const DEFAULTS_FILE = 'config/config.default.json'
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const c = (s: string): string => `<code>${s}</code>`

/** A table whose cells carry their column name, so it can stack on a phone. */
export const tbl = (caption: string, head: string[], rows: string[][]): string =>
  `<div class="tw"><table class="t"><caption>${caption}</caption><thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((cell, i) => (i === 0 ? `<th scope="row" data-label="${head[0]}">${cell}</th>` : `<td data-label="${head[i]}">${cell}</td>`)).join('')}</tr>`)
    .join('')}</tbody></table></div>`

export function featureSections(): FeatureSection[] {
  const defaults = readRepoJson<Record<string, unknown>>(DEFAULTS_FILE)
  const raw = (key: string): unknown => at(defaults, key, DEFAULTS_FILE)
  /** The default of a config key, as code. */
  const d = (key: string): string => c(esc(JSON.stringify(raw(key))))
  const onOff = (key: string): string => (raw(key) ? 'on' : 'off')
  const experts = loadExperts(REPO_ROOT)
  const [exampleId, exampleRecord] = Object.entries(raw('models') as Record<string, unknown>)[0]
  const wallMin = Number(raw('consensus.maxWallMs')) / 60000

  const providers = [
    ['GPT', 'Codex CLI on your machine', c('codex login')],
    ['Claude reviewer', 'Claude Code CLI in an empty temporary directory', 'Claude Code login'],
    ['Gemini', `Gemini API (default), or the Antigravity CLI ${c('agy')} (opt-in)`, c('GEMINI_API_KEY')],
    ['Grok', 'xAI API', c(String(raw('providers.grok.apiKeyEnv')))],
    ['OpenRouter models', 'OpenRouter API. One key gives a built-in panel of three models from three vendors, all through one router', c(String(raw('providers.openrouter.apiKeyEnv')))],
    ['Local models', `Ollama or LM Studio on ${c('localhost')}`, 'no key by default'],
    ['Amazon Bedrock', 'Bedrock OpenAI-compatible endpoint in your AWS account', c('AWS_BEARER_TOKEN_BEDROCK')],
  ]

  return [
    {
      id: 'commands',
      title: 'Commands and tools',
      brief: 'Slash commands in Claude Code, MCP tools with the same names on every other host.',
      html: `
<p>In Claude Code you type slash commands. Every other host calls the MCP tool with the same name. All of them advise: the server reads and reasons, and it never edits your files.</p>
${tbl('Review commands', ['Command', 'MCP tool', 'What it does'], [
  [c('/deliberation:consensus'), `${c('consensus-step')}, ${c('consensus')}`, 'The full loop: blind verdict, panel review, adjudication and revision, round by round, until the panel agrees or the round cap is reached.'],
  [c('/deliberation:ask-all'), `${c('ask-all')}, or ${c('panel')} plus ${c('ask-one')}`, 'One question to every configured reviewer in parallel. The answers come back independently, with no cross-talk.'],
  [`${c('/deliberation:ask-gpt')}<br>${c('/deliberation:ask-gemini')}<br>${c('/deliberation:ask-grok')}<br>${c('/deliberation:ask-openrouter')}`, 'same names', 'One question to one provider for a single-shot second opinion.'],
])}
${tbl('Setup and upkeep commands', ['Command', 'What it does'], [
  [c('/deliberation:setup'), 'Configures the provider servers and the orchestration rules. One time.'],
  [c('/deliberation:help'), 'How to use Deliberation on your host, with example prompts to paste.'],
  [c('/deliberation:doctor'), 'Health check of config, provider CLIs and keys, sessions and debug flags, and path drift, with fixes. Read-only.'],
  [c('/deliberation:ping-models'), 'Sends one short call to every model in ask-all or consensus and prints status, time against timeout, tokens in and out. Billed: one call per model, plus one retry on a transient error.'],
  [c('/deliberation:dashboard'), 'Starts the local read-only dashboard and prints its URL.'],
  [c('/deliberation:analyze'), 'Reads recent runs and suggests model, reasoning effort and fan-out changes. Advisory.'],
  [c('/look'), 'Shows or changes how reviews look: full with flags and banners, or minimal with one plain sign. In an older Claude Code: /deliberation:change-look.'],
  [c('/deliberation:stats'), 'Shows the numbers-only records and your ratings of finished runs, with every field of the latest one. Read-only, nothing is sent.'],
  [c('/deliberation:codex-login'), 'Logs GPT in on this machine with a ChatGPT device login: a link and a one-time code.'],
  [c('/deliberation:reload-mcp'), 'Cycles the dashboard process and audits the MCP processes after an update.'],
  [c('/deliberation:grok-files'), 'Lists, prunes or garbage-collects files uploaded to Grok.'],
  [c('/deliberation:uninstall'), 'Removes the MCP config, rules and aliases.'],
])}
<p>${c('panel')} returns the exact provider names a fan-out would call, without calling them. Providers that cannot answer right now are listed under ${c('unavailable')} with the reason and are skipped.</p>`,
    },
    {
      id: 'consensus',
      title: 'Consensus',
      brief: 'Blind verdict first, no self-approval, no silent dismissal. Round cap, quorum and arbiter are settings.',
      html: `
<p>${c('/deliberation:consensus')} runs an advisory review by default, as do direct ${c('consensus-step')} calls. Ask for a sign-off by name when you need signed proof. Then every selected reviewer must approve with valid JSON. The host agent writes the review prompt, votes, and rules on objections, so the engine holds it to three rules.</p>
<ul class="rules">
<li><b>Blind verdict first.</b> The host agent records its own verdict before the panel is revealed. The engine does not reveal the panel until it is recorded.</li>
<li><b>No self-approval.</b> A round converges only when enough reviewers answered, the last answer of every reviewer in the run approves, none rejects, no accepted issue is left open, and the host approves. The host's own vote cannot close a round.</li>
<li><b>No silent dismissal.</b> Every dismissed or deferred issue carries a written reason in the final report. The engine refuses an adjudication that dismisses an issue without one.</li>
</ul>
${tbl('Consensus settings, under the consensus key', ['Key', 'Default', 'What it controls'], [
  [c('maxRounds'), d('consensus.maxRounds'), `Main review rounds, from 1 to 50. Sign-off can reopen for up to two extra rounds.`],
  [c('strictFromRound'), d('consensus.strictFromRound'), `Stop rule of ${c('/consensus')}: from this round, in a reviewer's second and later structured replies, a request for changes whose blockers state no failure (${c('Input: ... Result: ... Expected: ...')}; in a sign-off, none concerns correctness or security) ends the run as ${c('stopped')}, without agreement and with the blockers open. Closing conditions and earlier blocker references are exempt. Free-text replies keep every blocker. ${c('0')} turns it off.`],
  [c('freshVoice'), d('consensus.freshVoice'), 'Final sign-off reviewer. Automatic selection prefers a vendor outside the main panel.'],
  [c('policyRemote'), d('consensus.policyRemote'), 'First matching remote name in preference order, otherwise the sole remote. Its HEAD supplies checks and signers.'],
  [c('signersFallback'), d('consensus.signersFallback'), 'Trusted checkout and named remote for keys when the review policy lacks allowed_signers. Never supplies checks.'],
  [c('signingKey'), d('consensus.signingKey'), 'Path to your hardware key or passphrase-protected Ed25519 key in the printed signing command.'],
  [c('qualifyQuorum'), d('consensus.qualifyQuorum'), 'Distinct known model identities that must approve the current plan and material for sign-off. Aliases of the same model count once. Set this in config.'],
  [c('quorumFloor'), d('consensus.quorumFloor'), `Reviewers that must answer for a round to count. Below it the run ends unresolved with ${c('stopReason')} ${c('quorum-lost')}.`],
  [c('blindVote'), d('consensus.blindVote'), `Adds a blind pre-vote by the arbiter in the server-side ${c('consensus')} tool, at the cost of one extra call. The host-driven loop always starts with a blind verdict.`],
  [c('arbiter'), d('consensus.arbiter'), `Who rules on the issues: the host agent, a provider, ${c('openrouter:&lt;alias&gt;')}, or a model record by id.`],
  [c('maxWallMs'), `${d('consensus.maxWallMs')} (${wallMin} min)`, `Time budget of a loop. It stops before the next round with ${c('stopReason')} ${c('budget-exhausted')}; a call still running when the budget ends is cut and reported as a timeout. ${c('consensus-step')} counts the reviewers' time only, not the host's time between rounds.`],
])}
<p>${c('init')} returns an estimate of the reviewers' time and cost before any provider is called, taken from the earlier calls of the same reviewers. During an advisory review, Claude Code shows a band above the message box: who works now, the time that has passed and the last result. Every reply also carries the text for the user: a sentence for each step, and at the end the result with each condition and open point. ${c('"look": "minimal"')} shows both without flags, banners and movement. ${c('dispatch_peers')} and the reply that ends the run return what was spent: wall time split into reviewer and host time, and tokens per reviewer. A price appears for a model listed under ${c('pricing')} (default ${d('pricing')}), in USD per million tokens. Claude Code can also report the review cost directly. The host agent's own tokens are not counted.</p>
<p>Round 1 asks for all blockers. Later rounds ask for new blockers on changed material or with a concrete failure. Sign-off can find the latest matching local review. Use ${c('continue: true')} to resume its findings or ${c('continue: false')} to start fresh. You can also pass the earlier ${c('carry')} unchanged. Advisory accepts text. Sign-off stores the decision and blocker ledger locally and returns an authenticated ${c('carry:&lt;id&gt;')} token. Outstanding blockers, conditions, risks and needs reopen under their original ids. Include the original providers and models. Changed material starts discovery again.</p>
<p>When the main panel agrees, sign-off requests a fresh review of the final plan without the earlier discussion. A failed or invalid fresh reply ends the run unresolved. New blockers and open findings from other attempts on this machine can reopen the review. After a fresh objection, the expanded panel must agree and a second history-free review must approve the final plan. The server checks every project lineage visited by the run, including interrupted attempts, and checks again when evidence arrives. The local registry keeps findings for this user even with sessions off.</p>
<p>Sign-off reports reviewer identities and blocker impact. Your signature covers the request, decision class and reviewed paths. From a trusted checkout, start ${c('node scripts/attest.js watch')} in your own terminal for live progress and signing prompts. Never let the host start it. If the path list changes, inspect the new scope and sign again. Removing a reviewed file still prevents sign-off. Unverified claims require signed acceptance. The engine lists premises, critical assumptions without matching evidence and unmatched quotes.</p>
<p>On request, before round 1, ${c('/consensus')} asks a fresh Claude Opus 5.6 reader with high effort to check a plan against its sources or reproduce problems in a diff. It uses the host model if Opus is unavailable. The reader sees no conversation and has no vote. Claude checks the evidence before acting. It is off by default, and a follow-up that already had a fresh read skips it.</p>
<p>Claude always uses the review JSON schema. Codex uses JSON when its CLI supports ${c('--output-schema')}. Gemini uses JSON on the API and text on ${c('agy')}. For Grok, OpenRouter, LM Studio, Ollama and Bedrock, set ${c('structuredReplies')} on the provider or model when it supports strict JSON Schema. The default is ${d('providers.grok.structuredReplies')}. The model setting takes precedence. An invalid JSON review blocks agreement and keeps the reviewer on the panel.</p>
<p>A reviewer that fails two rounds running is dropped from the panel and reported once under ${c('droppedProviders')}. A drop ends the run unresolved, because the others cannot agree for it. Sign-off confidence is at most low with a plan alone, an unknown required check or a checklist item no approving voice checked. The confidence label follows the evidence, not the speed: low when any approval came from free text, the approval is on conditions, a reviewer still asked for material, or no approving reviewer had the material; otherwise high when two or more approving reviewers had the material under review, and medium with one. The report lists that evidence.</p>
<p>Two entry points share the engine. ${c('consensus-step')} lets the host agent drive the loop as arbiter, one action per call: ${c('init')}, ${c('record_blind')}, ${c('dispatch_peers')}, ${c('submit_adjudication')}, ${c('submit_revision')} and, for sign-off, ${c('dispatch_fresh')}, ${c('confirm_scope')}, ${c('accept_unverified')}, ${c('run_checks')} and ${c('attest_check')}. ${c('consensus')} runs the whole loop server-side with a provider as arbiter.</p>
<p>Sign-off starts with the original ${c('userRequest')}, a decision, a blocking criterion and the checks you still need to execute. Before seeing the host’s frame, each initial reviewer uses one extra call to define the question, blockers, exclusions, premises and checks. The report compares their frames and lists any failed passes. Sign-off needs a valid independent frame from every final panel approver. Reviewers answer a challenge each round. Agreement can converge in every decision class. To confirm scope or accept unverified claims after convergence, inspect the payload and run the printed command in your own terminal with a hardware key or passphrase-protected Ed25519 key. Keep the passphrase out of chat. The host submits your signature for verification. After convergence, ${c('run_checks')} asks you to sign each ${c('check:&lt;id&gt;')} command from the repository’s remote default branch and the reviewed tree before execution. The temporary export links local ${c('node_modules')} when available and runs with your permissions. Restart sign-off if the policy commit changes. Other checks require your signed evidence through ${c('attest_check')}. Plan revisions and changed material require fresh evidence. Material changes after convergence require a new review. Sign-off requires both live qualification and independent replay of the recorded evidence. The report explains what still blocks sign-off and who can fix it. Open ${c('summaryPath')} for a private Markdown summary that updates after evidence changes.</p>
<p>The default ${c('signoff-reviewer')} and any expert you choose report coverage of correctness, security, data loss, rollback, failure modes and operability. Every voice must agree to the rulings on blockers and noted risks against the final plan and files. The reviewer who raised a duplicate risk must acknowledge its own ruling. Disagreement reopens the issue.</p>
<p>Sign-off requires evidence for dismissals and deferrals, rulings on risks and answers to requests for material. It caches reviewed files by SHA-256, including a Git diff generated from ${c('diff: {target, head}')}. If a file changes during a round, the review ends unresolved.</p>
<p>Pass the files under review as ${c('files')} on ${c('init')}. In sign-off each reviewer gets the file snapshots inline every round. Codex and Gemini on ${c('agy')} also run in isolated snapshot directories. In advisory mode every reviewer gets the text of the files too, except Gemini on ${c('agy')} and Codex above 512 KiB in total, which get paths to open. Each opinion says whether it ${c('sawFiles')}, and ${c('fileBlind')} lists the reviewers that did not.</p>`,
    },
    {
      id: 'providers',
      title: 'Providers and models',
      brief: 'Choose from GPT, Claude, Gemini, Grok, OpenRouter, Amazon Bedrock and local models.',
      html: `
<p>You need at least one provider. Any subset works. Every provider advises; only Gemini can also implement, through the Antigravity CLI in the Claude Code plugin.</p>
${tbl('Providers', ['Provider', 'How it connects', 'You need'], providers)}
<h3 id="claude-reviewer">Claude reviewer</h3>
<p>Set ${c('providers.claude.enabled')} to ${c('true')} (default ${d('providers.claude.enabled')}) to add a file-blind reviewer. Calls count against your Claude usage. The CLI receives files inline and runs without tools, MCP servers or session persistence.</p>
<p>Under ${c('providers.claude')}, ${c('model')} defaults to ${d('providers.claude.model')}, ${c('effort')} to ${d('providers.claude.effort')}, ${c('bin')} to ${d('providers.claude.bin')} and ${c('timeoutMs')} to ${d('providers.claude.timeoutMs')}. Restart the server after changing these four settings.</p>
<h3 id="openrouter">OpenRouter built-in panel</h3>
<p>With ${c('OPENROUTER_API_KEY')} set and no model records of your own, three built-in records join ${c('ask-all')} and ${c('consensus')}: ${c('z-ai/glm-5.3-flashx')}, ${c('openai/gpt-6.1-sol')} and ${c('google/gemini-3.8-flash')}. All three calls go through one router. Declare your own records under ${c('models')} and they replace the built-in panel.</p>
<pre><code>${esc(JSON.stringify({ models: { [exampleId]: exampleRecord } }, null, 2))}</code></pre>
<h3 id="local">Local models</h3>
<p>Ollama and LM Studio need no key by default. Each has its own block, ${c('providers.ollama')} (default ${d('providers.ollama.apiBase')}) and ${c('providers.lmstudio')} (default ${d('providers.lmstudio.apiBase')}). Declare a model with ${c('provider: "ollama"')} or ${c('provider: "lmstudio"')}.</p>
<h3 id="bedrock">Amazon Bedrock</h3>
<p>Set ${c('AWS_BEARER_TOKEN_BEDROCK')} to a Bedrock API key and declare a model with ${c('provider: "bedrock"')} and a Bedrock model or inference profile ID. ${c('providers.bedrock')} defaults to the bedrock-runtime endpoint in ${c('providers.bedrock.region')}, else ${c('AWS_REGION')}, and its ${c('defaults')} block sets effort, temperature, ${c('maxTokens')} and timeout for every Bedrock record. With ${c('providers.bedrock.auth')} set to ${c('"aws"')}, requests are signed with the AWS credentials you already have and no API key is needed. Without the Codex CLI, ${c('init --bedrock')} seats two GPT voices on Bedrock.</p>
<h3 id="gemini">Gemini: API key or agy</h3>
<p>With ${c('GEMINI_API_KEY')} set, every advisory Gemini call goes to the Gemini API, model ${c('providers.gemini.apiModel')} (default ${d('providers.gemini.apiModel')}). Without a key, Gemini falls back to the Antigravity CLI ${c('agy')}. ${c('providers.gemini.transport')} (default ${d('providers.gemini.transport')}) pins the choice: ${c('auto')}, ${c('api')} or ${c('agy')}.</p>
<p class="warn">Before choosing ${c('agy')}, read the Antigravity terms, section 6. They list using third-party software to access the service as a breach that may be grounds for suspension. Deliberation drives ${c('agy')} as third-party software. An API key avoids that.</p>
${tbl('Routing and timeouts', ['Key', 'Default', 'What it controls'], [
  [c('routing.maxFanout'), d('routing.maxFanout'), `How many OpenRouter models ${c('ask-all')} calls.`],
  [c('routing.timeoutPolicy'), d('routing.timeoutPolicy'), `Parallel reviewers share the longest selected limit. ${c('"per-provider"')} keeps each limit.`],
  [c('providers.defaults.timeout'), `${d('providers.defaults.timeout')} in the default config`, 'Shared ceiling in ms for providers other than Claude.'],
  [c('providers.&lt;name&gt;.timeout'), 'unset', `Overrides the default for one provider. A model record's own ${c('timeout')} still wins.`],
  [c('providers.&lt;name&gt;.stream'), `Gemini API and OpenRouter ${d('providers.gemini.stream')}, Bedrock, Ollama and LM Studio ${d('providers.bedrock.stream')}`, `Streaming delivers partial text and usage to the bridge. Long timeouts work with streaming on or off. The endpoint must accept ${c('stream_options.include_usage')} to stream. A model record's ${c('stream')} overrides the provider.`],
  [c('providers.&lt;name&gt;.enabled'), `${d('providers.grok.enabled')}; OpenRouter ${d('providers.openrouter.enabled')} until a key is set up`, `${c('false')} turns the provider off. Fan-outs skip it and direct calls return ${c('errorKind')} ${c('"disabled"')}. Read per call, no restart.`],
])}`,
    },
    {
      id: 'experts',
      title: 'Experts',
      brief: `${experts.length} personas, each a prompt file. Call one as a tool or give the whole panel that role.`,
      html: `
<p>${experts.length} personas, each a prompt file in ${c('prompts/')}. Call one as a tool, or pass ${c('expert')} to a fan-out tool and every reviewer on the panel takes that role.</p>
${tbl('Expert personas', ['Expert', 'Tool', 'Used', 'Ask it'], experts.map((x) => [esc(x.name), c(x.key), esc(x.when), x.asks.map((a) => `"${esc(a)}"`).join('<br>')]))}
<p>Skip the experts for simple file operations, the first attempt at a fix, and questions your agent can answer directly.</p>`,
    },
    {
      id: 'dashboard',
      title: 'Dashboard',
      brief: 'An opt-in local page that draws each run as a capture, one lane per voice. Read-only, bound to 127.0.0.1.',
      html: `
<p>An opt-in local page that draws each run as a timeline with one lane per voice. It is read-only and never changes Deliberation state. Nothing is recorded until ${c('dashboard.enabled')} is ${c('true')}.</p>
${tbl('Dashboard views', ['View', 'What it shows'], [
  ['Live', 'The run in progress, one lane per voice on a shared time axis. For /consensus also the current step with its usual time, a signature you owe, each finding with its ruling, and why a run is not signed off.'],
  ['Runs', 'Past runs with status, tool, tokens and duration. Open one for its rounds, per-provider latency and event table.'],
  ['Config', 'Provider health and the effective config after defaults.'],
  ['Stats', 'Latency and tokens per model, verdict agreement, runs per day.'],
  ['Analyzer', 'Models that agree more than they add, per-project failures and latency, request size against timeouts.'],
])}
${tbl('Dashboard settings, under the dashboard key', ['Key', 'Default', 'What it controls'], [
  [c('enabled'), d('dashboard.enabled'), 'Journals runs and allows the dashboard to start. Bound to 127.0.0.1 only.'],
  [c('capture'), d('dashboard.capture'), `${c('"metadata"')} journals run and verdict metadata only. ${c('"content"')} also journals prompts and responses, secret-scrubbed.`],
  [c('showPII'), d('dashboard.showPII'), 'The page redacts likely personal data in displayed content unless this is on. It does not change what is on disk.'],
  [c('port'), d('dashboard.port'), 'Local port. The printed URL carries a per-start token, the only credential.'],
  [c('maxRuns'), d('dashboard.maxRuns'), `Newest run journals kept. ${c('-1')} keeps all.`],
  [c('maxAgeDays'), d('dashboard.maxAgeDays'), `Days a run journal is kept. ${c('-1')} keeps all.`],
])}
<pre><code>npx -y @antonbabenko/deliberation-mcp dashboard
npx -y @antonbabenko/deliberation-mcp dashboard --stop</code></pre>`,
    },
    {
      id: 'sessions',
      title: 'Sessions',
      brief: 'Opt-in run history on disk: fetch a past run, run it again, annotate it.',
      html: `
<p>Opt-in run history on disk. With ${c('sessions.persist')} on, ${c('consensus')}, the host-driven loop and ${c('ask-all')} return a ${c('sessionId')}.</p>
${tbl('Session tools', ['Tool', 'What it does'], [
  [c('session-get'), 'Fetches the opinions, verdict and annotations. Sign-off also includes the final plan, version and hash.'],
  [c('session-revisit'), 'Runs the recorded question again with the current providers and config, and saves a linked child record.'],
  [c('session-annotate'), "Appends a note to a run's audit trail."],
])}
${tbl('Session settings, under the sessions key', ['Key', 'Default', 'What it controls'], [
  [c('persist'), d('sessions.persist'), 'Writes one record per run, with its question and findings, to this store. Sign-off keeps its own records either way.'],
  [c('captureText'), d('sessions.captureText'), "Also stores each provider's response body, secret-scrubbed. Sign-off records keep the final plan even when this setting is off."],
  [c('maxRecords'), d('sessions.maxRecords'), `Newest records kept. ${c('-1')} keeps all.`],
  [c('maxAgeDays'), d('sessions.maxAgeDays'), `Days a record is kept. ${c('-1')} keeps all.`],
])}`,
    },
    {
      id: 'analyze',
      title: 'Analyze and doctor',
      brief: 'Tuning advice from your own runs, a read-only health check, and a live ping of every model.',
      html: `
<p>${c('analyze')} reads the opt-in debug log and the session store and returns tuning advice. It writes nothing. Timing and agreement are reported side by side and are not joined.</p>
<ul>
<li>Timing: per-model p50, p95 and max latency over successful calls, mean tokens, cached share of prompt tokens, error rate, reasoning effort. Needs ${c('debug.enabled')}.</li>
<li>Agreement: the verdict agreement rate per model, from the session store.</li>
<li>Advice: drop a slow or redundant model from ${c('ask-all')}, lower a model's reasoning effort, change ${c('routing.maxFanout')}.</li>
</ul>
<p>${c('doctor')} is a read-only health check. Each finding has a status (${c('ok')}, ${c('warn')}, ${c('fail')}, ${c('info')}), a message and, where one exists, a fix. Pass the project ${c('cwd')} to check the policy commit, signers, checks, signing key and sign-off reviewers. It makes no provider call and starts no login. Run it first when a provider is missing from ${c('panel')}.</p>
<p>${c('ping-models')} is the live check that comes after: one short billed call (plus one retry on a transient error) to every model in ${c('ask-all')} or ${c('consensus')}, with its configured model, effort, timeout and ${c('maxTokens')}. It reports each model's status, time against its timeout, and tokens in and out, so a dead key, a model without access or a too-small ${c('maxTokens')} shows up before a real run.</p>
<p>The debug log is off by default (${c('debug.enabled')}). It records one line per provider call and per consensus round, and never prompts, responses or issue descriptions.</p>
<p>The problems log is off by default too (${c('debug.problems.enabled')}). It records each attachment a voice did not receive and each failed call, with the file path or the error kind, so you can watch for failures a session did not show.</p>`,
    },
    {
      id: 'privacy',
      title: 'Privacy defaults',
      brief: 'No telemetry, no update check. History, debug log and dashboard are off until you turn them on. A numbers-only run record stays on your disk.',
      html: `
<p>Deliberation sends nothing to its author. There is no telemetry, analytics, crash reporting or update check. Your prompt, attached files and the orientation bundle go only to the providers you enabled.</p>
${tbl('What is on or off before you change anything', ['Setting', 'Default', 'Meaning'], [
  [c('stats.enabled'), onOff('stats.enabled'), 'One line of numbers per finished consensus run on your disk: counts, times, tokens and model names. No text, no paths, never sent.'],
  [c('stats.askRating'), onOff('stats.askRating'), 'One question after a review: good, fine or bad, a reason, and your own words if you write any. Kept next to the run record; this plugin never sends it. While your company\'s own plugin collects ratings, a review that you rate fine or bad is also described in plain words and written to a file, and that plugin gets your words and the review only after your yes.'],
  [c('sessions.persist'), onOff('sessions.persist'), 'No run history on disk.'],
  [c('sessions.captureText'), onOff('sessions.captureText'), 'No response bodies stored, even with history on.'],
  [c('debug.enabled'), 'off', 'No latency and token log.'],
  [c('debug.problems.enabled'), 'off', 'No log of skipped attachments and failed calls.'],
  [c('dashboard.enabled'), onOff('dashboard.enabled'), 'No run journal, no local page.'],
  [c('dashboard.capture'), d('dashboard.capture'), 'With the dashboard on, prompts and responses are still not journaled.'],
  [c('orientation.enabled'), onOff('orientation.enabled'), `Up to ${raw('orientation.maxFiles')} repo files and ${raw('orientation.maxBytes')} bytes (one of ${c('AGENTS.md')} or ${c('CLAUDE.md')}, manifests, ${c('README.md')}) are added to requests for file-blind providers (Claude, Grok, OpenRouter, Bedrock, Ollama, LM Studio and Gemini on an API key) outside sign-off runs. Set it to ${c('false')} to stop this. Files you pass to ${c('/consensus')} for review go to the same providers either way.`],
])}
<p>Each vendor's own terms apply to what it receives. The ${c('codex')} and ${c('agy')} CLIs run in the current directory and can read files there.</p>`,
    },
    {
      id: 'config',
      title: 'Config file',
      brief: 'One JSON file with a published schema. Most keys reload without a restart.',
      html: `
<p>One JSON file: ${c('~/.config/deliberation/config.json')} (Windows: ${c('%APPDATA%\\deliberation\\config.json')}). ${c('DELIBERATION_CONFIG')} overrides the path. Most keys hot-reload; timeouts and model pins are read once at server start.</p>
${tbl('Top-level sections', ['Section', 'Holds'], [
  [c('providers'), 'Connection settings per provider: enabled, key variable, endpoint, model, reasoning effort, timeout.'],
  [c('models'), 'Named model records for OpenRouter, Amazon Bedrock, Ollama and LM Studio, with their fan-out and consensus eligibility.'],
  [c('routing'), 'Fan-out cap and the timeout policy for parallel calls.'],
  [c('consensus'), 'Arbiter, round cap, quorum, blind vote, wall-time budget.'],
  [c('sessions'), 'Run history on disk.'],
  [c('debug'), 'Latency, token and voting log, and the problems log.'],
  [c('orientation'), 'The repo files sent to providers that cannot read your files.'],
  [c('dashboard'), 'The local read-only dashboard.'],
])}
<p>The quickest way to a working file is ${c('npx -y @antonbabenko/deliberation-mcp init')}: it finds your keys and CLI logins, writes the config, pings each provider and runs one short demo consensus. It never prints key values.</p>`,
    },
  ]
}
