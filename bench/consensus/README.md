# Consensus reviewer benchmark

Does a changed rule, prompt or reviewer make reviews better or worse? This benchmark answers with real bugs from this repository's own history. The engine, prompts and provider configuration come from the checkout that runs it. The code under review comes from each case's pinned commits.

| Set | Command | Cases | What it measures |
| --- | --- | --- | --- |
| Round 1 | `npm run bench:consensus` | 19: 13 with 29 known bugs, 6 clean | Which bugs one reviewer finds at first sight, and what it invents |
| Whole reviews | `npm run bench:full` | 5: 4 pull requests with 16 known bugs, 1 clean | Whether the reviewer approves code that still has a known bug, and agrees once it is clean |

A **clean** case is a merged change of which no code line needed a repair later. That is not proof that it has no bug, so read what a reviewer says about it.

## Decide whether a change is better

1. Run both sets three times on the code before the change, and three times after it. Change one thing only.

   ```sh
   node bench/consensus/run.js --runs 3 --out before.json
   node bench/consensus/full.js --runs 3 --out before-full.json
   ```
2. Judge the findings. Word patterns only guess which bug a blocker describes, and a prompt that changes the wording changes the guess. This writes every different blocker once, without saying which result it comes from:

   ```sh
   node bench/consensus/judge.js before.json before-full.json after.json after-full.json --out sheet.json
   ```

   Fill in each `answer`: the ids of the bugs that the blocker really describes, `["real"]` for another true defect that the list does not have, or `[]` for anything else. A `real` one never counts against the rule. The table shows how many there were, because losing them is a loss. A person can do it, or a fresh Claude session that is told to follow `how` in the file and nothing about the change.
3. Compare. Join the two sets with a comma.

   ```sh
   node bench/consensus/compare.js before.json,before-full.json after.json,after-full.json --judged sheet.json
   ```

| First line | Means |
| --- | --- |
| **WORSE** | At least one measure fell so far that chance alone would do that to this measure in fewer than 1 of 40 comparisons |
| **BETTER** | At least one measure rose that clearly, and none visibly fell. Approving bugs less often is not enough: the reviewer must also find more |
| **MIXED** | One rose clearly and another looks worse: read the table and decide yourself |
| **NO CLEAR DIFFERENCE** | Not the same as "equal": see below |
| **INCOMPLETE** | A case is missing on one side, or in one of the sets more than one run in ten has no full answer. Repeat those cases and join the new file with a comma |

`DRAFT` in front means that blockers were not judged yet. `--fail-if-worse` gives exit code 1 for WORSE, MIXED and INCOMPLETE.

**What it can see.** These figures come from a simulation of the bundled cases with three runs:

| What really changed | Called worse |
| --- | --- |
| Nothing | 5 or 6 of 100. Called better: 2 of 100 |
| Bugs caught in the first round fall from 70% to 50% | 6 of 10, with five runs 7 of 10 |
| The same fall in the whole reviews only | 3 or 4 of 10, because there are only four with bugs |
| Wrong blockers in 60% of the answers instead of 20% | Always |

So repeat a surprising result before you act on it, and read the table also when the verdict is calm. The result holds for these cases. It is not a promise about other code.

## Round 1

Use a clone with the case commits available and a working voice in your consensus panel. **Each run makes real model calls and uses time and plan quota.** In December 2026 GPT used about 58,000 tokens and 96 seconds per call, on average over the six older cases. One pass over both sets is 32 to 44 calls. From the repository root, run all cases once with `codex`, or choose a subset and repeat it.

```sh
npm run bench:consensus
node bench/consensus/run.js --cases estimate-budget,subsecond --voice codex --runs 3 --out bench/consensus/results/before.json
```

Each run gets the code of the case's commit in a fresh folder in the OS temporary directory, with a Git history of that one state, so that a reviewer cannot look up the fix. When a case has a base, the runner attaches the full base-to-head diff first, then the listed files. It calls `consensus-step` in process with `init`, a neutral `record_blind` and one `dispatch_peers`. It removes the folder after the call, including on errors. There is no Claude arbiter, adjudication, revision or later round.

The table shows the reviewer's verdict, known bugs caught, unmatched blocker count, wall time in milliseconds and total tokens. The JSON array defaults to `bench/consensus/results/<timestamp>.json` and is updated after each run. It includes the case revisions, voice, model, parsed critical issues and notes, provider time (`ms`), server wall time (`wallMs`), token breakdown and score. Missing usage is `null` and displays as a dash. Check `sawFiles` and `workspaceMutated` before comparing results. A run whose reviewer gives no answer (an error or a timeout) is saved with an `error` field and no score, and the benchmark goes on with the next run; it is listed under the table and makes the command exit nonzero. Any other runner error stops the benchmark. Missed bugs and rejections do not change the exit code.

## Interpret the scores

Only blocker descriptions count. Any case-insensitive pattern for a bug earns one hit for that ID, even with repeated matches. One blocker can catch several bugs. These matches are guesses: judge them before you compare two results. Read every `other` blocker printed below the table. It may be a missed paraphrase, a new real bug or a false alarm.

A clean case has no known bugs, so every blocker goes to triage.

These are public changes from this repository, and a model may have seen a later fix in training. Treat the numbers as a comparison on these cases, not as a grade of the reviewer.

## Whole reviews

`full.js` replays a pull request through all rounds. A stage is the code as it stood in one round, with the bugs that a later commit fixed. A script takes Claude's place, so that a difference comes from the rules or the reviewer:

- Every round shows the next stage, whatever the reviewer said. All reviewers walk the same path, and the word patterns do not steer it.
- On the way it takes every blocker into the next revision. On the last, clean stage it approves and defers what is still raised.
- A review ends in agreement when the reviewer approves the clean stage too.

```sh
node bench/consensus/full.js --dry-run
node bench/consensus/full.js --cases plugin-updates --voice codex --runs 3 --out plugin-updates.json
```

`--dry-run` calls no model. It checks the commits, builds every stage and estimates calls and tokens. The commits of a pull request are not on the main branch, so the first run may stop and print the `git fetch` command it needs. `--max-rounds` changes the round limit.

Two numbers matter most. **Approved with a known bug**: the reviewer said yes to a stage that still had one and named none. **Agreed on the clean code**: the review came to a good end once every known bug was fixed. "Missed" is a bug that the reviewer had in front of it and never raised. "Not reviewed" is one whose stage it never reached, because the run broke off.

## Check the answers

```sh
npm run bench:verify
npm run bench:verify -- --full
```

Each known bug has a `proof`: tests of the commit that fixed it. The command calls no model. It runs those tests on the case's code, where they must fail, and on the fix, where they must pass. Most tests that fail only because something they need does not exist yet are refused, but read the failure of a new proof yourself. One test can prove more than one bug. `estimate-budget` K2 has no such test. The fix of `subsecond` is on a branch: `git fetch https://github.com/aignatenko88/deliberation.git 4001469ef29c00b82ffec0172267cf39b098b465` if it is missing.

## Score an independent review

Save the reviewer's blockers as a JSON array in `findings.json`. Omit notes.

```json
[
  { "description": "A 250ms budget displays as 0s." }
]
```

```sh
node bench/consensus/score.js --case subsecond --findings findings.json
```

This prints `caught`, `missed` and `other` without calling a model.

## Run a private case list

Cases from another repository, or ones that must not be published, can live in a JSON file outside this repository. Pass it with `--cases-file` and the repository its commits come from with `--repo`:

```sh
node bench/consensus/run.js --cases-file ~/bench/infra-cases.json --repo ~/src/infra --out ~/bench/results/gpt.json
```

The file is an array of cases in the same shape as `cases.json`. A known bug without `patterns` is not scored automatically: the table shows it as `+N by hand` and the result lists it under `unscored`, so compare those blockers with the bug's summary yourself. Keep the output file outside this repository too: it contains the reviewer's text about the private code.

## Add a case

1. Find a historical head containing the bug and a fix that came with a test. Check the full diff with `git diff <base> <head>` or use a null base for a file-only review.
2. Copy an entry in `cases.json`. Give it a unique ID, a neutral title, repository-relative file paths at that head, the `code-reviewer` expert, a decision and a concrete bar for blockers. Keep the answer out of the prompt.
3. Give each known bug a case-local ID, summary, fixing commit, specific regex strings and a `proof` with the fix, its test file and the exact test names. Use an empty `known` array for a clean case.
4. Add positive and unrelated negative examples in `test/bench-consensus.test.js`. Run `node --test test/bench-consensus.test.js` and `npm run bench:verify`; neither calls a model.
