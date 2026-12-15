# Consensus reviewer benchmark

Measure how many known bugs one Deliberation reviewer finds in round 1 on six historical cases. The engine, prompts and provider configuration come from the checkout running the benchmark. The files under review come from each case's pinned commit.

## Run a comparison

Use a clone with the case commits available and a working voice in your consensus panel. **Each run makes real model calls and consumes time and plan quota.** From the repository root, run all cases once with `codex`, or choose a subset and repeat it.

```sh
npm run bench:consensus
node bench/consensus/run.js --cases estimate-budget,subsecond --voice codex --runs 3 --out bench/consensus/results/before.json
```

Repeat the second command after a change with a different output filename. Hold the case list, run count and reviewer settings fixed except for the variable being tested. Compare catches per bug across repetitions, then compare wall time and token totals. Model responses and latency can vary between runs.

Each run gets a fresh detached worktree in the OS temporary directory. When a case has a base, the runner attaches the full base-to-head diff first, then the listed files. It calls `consensus-step` in process with `init`, a neutral `record_blind` and one `dispatch_peers`. It removes the worktree after the call, including on errors. There is no Claude arbiter, adjudication, revision or later round.

The table shows the reviewer's verdict, known bugs caught, unmatched blocker count, wall time in milliseconds and total tokens. The JSON array defaults to `bench/consensus/results/<timestamp>.json` and is updated after each run. It includes the case revisions, voice, model, parsed critical issues and notes, provider time (`ms`), server wall time (`wallMs`), token breakdown and score. Missing usage is `null` and displays as a dash. Check `sawFiles` and `workspaceMutated` before comparing results. A run whose reviewer gives no answer (an error or a timeout) is saved with an `error` field and no score, and the benchmark goes on with the next run; it is listed under the table and makes the command exit nonzero. Any other runner error stops the benchmark. Missed bugs and rejections do not change the exit code.

## Interpret the scores

Only blocker descriptions count. Any case-insensitive pattern for a bug earns one hit for that ID, even with repeated matches. One blocker can catch several bugs. Check the matches by hand and read every `other` blocker printed below the table. It may be a missed paraphrase, a new real bug or a false alarm.

The `clean-tests` probe has no known bugs, so every blocker goes to triage. Its seven files are the tests changed by `eb88ae2`, and its diff is that commit alone. The `subsecond` case exercises positive durations below 500 ms that round to zero. Its fix is `4001469`.

These are public changes from this repository. A model may have seen a later fix in training, and a reviewer with repository access can inspect Git history. Treat the numbers as a comparison on these cases.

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

1. Find a historical head containing the bug and verify its fix with `git show`. Check the full diff with `git diff <base> <head>` or use a null base for a file-only review.
2. Copy an entry in `cases.json`. Give it a unique ID, a neutral title, repository-relative file paths at that head, the `code-reviewer` expert, a decision and a concrete bar for blockers. Keep the answer out of the prompt.
3. Give each known bug a case-local ID, summary, fixing commit and specific regex strings. Use an empty `known` array for a false-alarm probe.
4. Add positive and unrelated negative examples in `test/bench-consensus.test.js`. Run `node --test test/bench-consensus.test.js` to check the cases and stubbed runner without model calls.
