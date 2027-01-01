# Deliberation: consensus on request

Deliberation gives this session one way to consult another model: a consensus run. Claude
commits a verdict first, one external model (a GPT model, or Gemini when GPT cannot answer)
reviews the same material, and the run ends when both agree, when the reviewer approves on
conditions in the last round, or when the last round ends with points still open.

## Start a run only when the user asks

Start a consensus run only when the user asks for it in the current session:

| The user says | Do |
|---------------|----|
| `/consensus ...` or `/deliberation:consensus ...` | Run the command |
| "get consensus", "run consensus" | Run `/consensus` on the plan, change or question in hand |
| "ask GPT", "ask Gemini", "get a second opinion", "what would another model say" | Run `/consensus` on the question; a model the user named is the reviewer |
| "ask all models", "with all models", "full panel" | Run `/consensus` with the whole panel |
| "sign off", "signed sign-off", "certify" | Run `/consensus` in sign-off mode, which needs the user's signatures |

Every other run is advisory, except a follow-up of an earlier sign-off. An advisory run needs
no signatures or required checks and skips the extra steps of a sign-off, such as the final
fresh review. In an advisory run GPT, and Gemini through `agy`, can read the live
project folder, including files Git ignores such as `.env`.

A task that another model could help with is not an ask. Plans, code and security reviews,
architecture decisions, repeated failed fixes and prose drafts stay with you until the user
asks. A run takes a few minutes and spends the user's tokens and GPT quota, so the user
decides when it is worth it.

## Use the command

Run `/consensus` (the `deliberation:consensus` command) and follow its text. It picks the
reviewer, logs GPT in when needed, and drives the `consensus-step` tool round by round. Do
not call `consensus-step` without the command text in front of you.

The single-shot tools and commands are turned off in this install: `ask-gpt`, `ask-gemini`,
`ask-grok`, `ask-openrouter`, `ask-all`, `ask-one`, the expert tools (`architect`,
`code-reviewer` and the rest), and the `gemini`, `grok` and `openrouter` bridge tools. Do not
look for them or work around their absence. If the user asks for one by name, say it is off
and offer a consensus run. `"surface": "all"` in `~/.config/deliberation/config.json`, then
`/deliberation:setup` and a restart, brings them back.

## After the run

Say in a few plain sentences what you changed and what else the user has to know. The `say` text
of the last reply gives the result and both positions on each open point, so do not list them twice. End your
answer with the `say` text of the last reply, word for word: it tells how the run ended. When
the user already chose what to do, end with one sentence about what you did instead, and tell before it
what in `say` still counts, also that the review is for guidance only. The
reviewer can be wrong: weigh its points before you act on them.
