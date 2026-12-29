# Compare review memory offline

From a checkout with dependencies installed, run the report on the full JSONL from
`npm run -s review-history -- OWNER/REPO`. Collect that file separately. Only collection needs
GitHub access. The report reads local files and writes one JSON object to stdout.

```sh
npm run -s ram-report -- history.jsonl > report.json
npm run -s ram-report -- history.jsonl --inventory runs.jsonl --baseline 7.9.0 > comparison.json
jq '.builds[] | {build, completed, rss: .metrics.treeBytes, time: .metrics.wallClockMs}' report.json
jq '.cohorts[].comparisons[] | {build, flags: [.changes[] | select(.regression)]}' comparison.json
```

Use full records without `--calls`. Keep the input private. The report drops repository names,
review text, models, paths and tool arguments. Keep numeric reports with release evidence.
For weekly comparisons, include both the baseline and candidate in the same input, once each
per round. Use disjoint exports to avoid counting a round twice.

## Optional workflow inventory

A workflow can stop before posting a review. To include those attempts, supply one JSON line
per review attempt, including retries. Use the GitHub review ID from the history line's
`sourceId` for a posted review, or explicit `null` when no record was posted.

```jsonl
{"sourceId":123,"conclusion":"success","toolFailures":0,"truncatedResults":1}
{"sourceId":null,"conclusion":"failure","oomKilled":true}
{"sourceId":null,"conclusion":"unknown"}
```

- Use `success`, `failure`, `timed_out`, `cancelled` or `unknown`. Set `oomKilled` only with
  independent evidence that the review was killed for memory. A sudden exit or an OOM kill
  in a shared cgroup alone cannot establish that. Failures and unknown exits without that
  evidence count toward `unknownExits`. The conclusion and kill counts overlap.
- Supply optional nonnegative integer `toolFailures` and `truncatedResults` from tool telemetry.
  A failed model call or a short response cannot establish either quantity.
- Extra fields, duplicate non-null IDs and invalid inventory rows stop the report.
  `noRecord` counts explicit null IDs. `unmatchedRuns` counts IDs without a decoded round.
  `unmatchedRounds` counts decoded rounds outside the inventory. Without this file,
  `inventory` is null and the report cannot count unposted attempts.

## Read the numbers

`rounds` counts decoded rounds. Replies are ignored. `undecodable` counts history's
`undecoded` markers and nonblank lines whose required data is malformed: the line kind,
`sourceId`, the record itself or the outcome and cut lists in its `meta`. A malformed
optional part, such as a reading, the call list or the memory block, counts as missing and
leaves the rest of the round in use. `partlyMalformed` counts the decoded rounds with such
a part, so a change in the record shape stays visible. Each build summary counts missing runner,
memory and call data across its rounds. `trimmed` counts records with entries in
`meta.omitted` or `meta.compacted`. Detailed memory and attempt timings can be cut silently,
so their absence alone cannot distinguish an older release from a cut. The report also reads
`meta.runSummary` when the detailed memory block is missing. `summaries` counts these
records, `logReferences` counts their workflow attempt pointers and `missingClocks`
counts records without a complete set of attempt timings.

Distributions use completed rounds only. They exclude incomplete rounds and rounds with a
matched unsuccessful or killed workflow. Unmatched rounds rely on the record's own outcome.
Each metric gives the observed sample size `n`, missing count, nearest-rank p50 and p95
(sorted position rounded up, starting at one) and maximum. Empty statistics are null.
Most samples are per round. `toolMs` pools individual recorded tool steps and counts steps
without durations as missing. Calls without step telemetry supply no steps.

- `treeBytes` uses the process tree RSS at the largest sample, falling back to
  `runner.peakMemoryBytes`. Shared pages can count several times and short processes can
  fall between samples. Role distributions cover only reported roles. `largest` counts
  rounds in which that role held the largest individual process.
- `averageRssBytes` divides `runner.memory.rssByteSeconds` by `sampledMs / 1000`.
  `gibSeconds` divides the same integral by 2³⁰. Both require positive sampled time.
  The sampler integrates between consecutive valid samples, omitting intervals across
  missed samples. The report needs no raw trace. Compare covered time, successful and
  missed sample counts and `sampleCoverage` (successful fraction of attempts) before
  interpreting a smaller integral. A gap can hide a peak.
- `cgroupSampledBytes` is the highest sampled group usage. Compare it with the starting
  usage, scope counts and kernel peaks at start and end. Kernel peaks can predate the
  review and shared groups can include other jobs. Only reported OOM events contribute.
  `historicalPeaks` counts peaks at or below the starting high water mark.
  `isolatedPeakBytes` requires an explicitly isolated job and a rise during the run.
  `cgroupAnonBytes` and `cgroupFileBytes` refer to the sampled peak.
- For profiles, compare `maxGapMs`, `samplingMs`, role `byteSeconds` and `largestEverBytes`.
  `proportionalBytes` counts only complete readings at the sampled tree peak.
  `analysisMs` is the total time to list uses, `analysisLeadMs` the time from launch until the review pipeline starts,
  and `analysisWaitMs` the time still spent
  waiting for them when setup has finished. The `analysis` object of a
  build gives these readings per mode (`worker`, `inline`, `fallback`). Compare its
  `afterAnalysisBytes` across modes and the separate `analysisWorkerPeakBytes` with the
  simultaneous tree peak.
- With shared tools, compare `sharedSessions`, `sessionFallbacks` and the total `registrationMs` across calls.
  `longestSearchQueueMs`, `longestSearchMs` and `searchWorkerPeakBytes` use the searches that reported.
  The worker peak is its process high-water mark and may include earlier searches.
- For side checks, `guardedSchedule` is 1 when admission is enabled and 0 for simulation.
  Compare `questions` with `eligibleSends` (including parse retries), `startedSends`, `answeredSends`,
  `failedSends`, `cancelledSends` and `peakSideChecks`. The sends measure transport outcomes.
  Check the final records separately for valid answers. Compare the longest actual wait
  (`maxCheckWaitMs`) with the estimates `maxGuardedWaitMs` and `maxClaimsFirstWaitMs`.
  The wait metrics require the full trace. Each run contributes at most one maximum.
  The `schedules` object of a build gives memory, review time, sends, waits and answered checks
  per mode (`shadow`, `guarded`), so both modes of one build can be compared.
- `peakClis` is the run maximum. `clisAtPeak` is the count at peak RSS.
  `callsAtPeak` counts attempts whose start through elapsed end includes that instant,
  including failures and fallbacks. It requires timings for every attempt.
  `wallClockMs` excludes queue time.
- `astSteps` counts reported structural searches. Completed checks count fresh answers
  by type, including conclusive claim and fix checks. A check list the record leaves out counts as zero.
  Only a malformed list or one named in `meta.omitted` or `meta.compacted` stays missing. Check counts,
  failed model calls and tool outcomes help detect savings from lost work.
- `outliers` identifies input line numbers where observed RSS exceeds the
  [#2161](https://github.com/manki-review/manki/issues/2161) reference of
  0.26 + 0.35 × peak CLIs by more than 1 GiB, including incomplete runs.

## Compare builds

`builds` uses the full Manki build SHA when recorded and the release version otherwise.
`cohorts` splits those summaries by memory limit, configured provider mix, peak CLI count,
first or later round, slicing and diff size (under 300, 300–800, over 800 lines).
The mix covers the round's finders, judge and dedup, plus the planner and second refuter
when they ran. It comes from `routing` and `models`, which stay when a record is cut. A stage
that moved to a fallback provider shows only while `models.fallbacks` is kept. A record
without `routing` has no known mix.

Pass an exact build or release as `--baseline` to compare matching cohorts with known
dimensions. The memory limit is the machine's memory when the runner sets no limit.
Check sample sizes in `versions`. Changes give candidate minus baseline and candidate
divided by baseline (null for a zero baseline). Missing pairs are omitted.
Flags mark increases above 5% in time, any increases in memory or failures and truncations,
or drops in sample coverage or completed checks. They prompt investigation. Even within
a cohort, inputs, models, cache state and runner conditions can differ. Repeat thin or
noisy comparisons on matched reviews before drawing conclusions.
