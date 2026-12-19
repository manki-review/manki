# Review memory

Review memory keeps the fix-rate history of a repo and saves decisions and facts at merge. With memory enabled, each PR round [records candidate facts](#facts-in-shadow-mode) after grading. They never enter a review prompt, hide a finding or change an approval. `/manki remember` saves a fact and `/manki forget` removes one, as [Remembered facts](#remembered-facts) says, and `/manki dismiss` ends a finding on its own PR only.

## Turn it on

Add to your `.manki.yml`:

```yaml
memory:
  enabled: true
```

For public repos, the token service keeps the central memory in a separate store for each repo. No secret is needed. Manki reads and writes it for the run the token service started, through endpoints such as `/memory/fix-rate/read` and `/memory/fix-rate/append`. Each request carries the run's OIDC token, which is GitHub's signed proof of which workflow run is asking, and the token service also checks that it started that run for the PR. It takes the repo from that proof and never from the request, so a run can write only its own repo's memory. The central memory holds only public repos' memory. A private repo needs a memory repo of its own, see [Private repos](#private-repos). Manki never writes its own secrets to memory: it redacts their values from everything it writes, and from every commit message in a memory repo.

In a memory repo of your own, when two runs write the same file at once, the later write is refused. Manki then reads the file again and writes to the new version. After three refused attempts it gives up with a warning, and the review goes on.

## Private repos

A private repo never uses the central memory. It keeps its memory only in a memory repo of its own, set with `memory.repo` and the `memory_repo_token` input (see [Use your own memory repository](#use-your-own-memory-repository)). On every run, Manki asks the API, with that token, whether the memory repo is private and has the same owner as the reviewed repo. If either check fails, memory is skipped. Manki takes the reviewed repo's visibility from the event, and asks the API when the event does not say. A failed lookup counts as private.

## When memory is skipped

Memory is skipped for a run, and the review goes on without it, when:

- a private repo has no `memory.repo`;
- `memory.repo` is set but `memory_repo_token` is not;
- for a private repo, the memory repo is not private, has another owner, or the token cannot read it;
- the token service refuses the run's memory requests.

The review body then says **Memory skipped:** with the reason and the fix, the round record keeps the reason in `memory.skipReason`, and the run log has a warning.

## Use your own memory repository

To keep memory in a repository of your own, set `memory.repo` and pass a token that writes it in the `memory_repo_token` input (see [Review memory token](#review-memory-token)). Manki then reads and writes that repository directly, with the repo's files in a folder named after the repo. For a private repo, the memory repo must be private and have the same owner. Without the token, Manki skips memory for the run and says so in the review. It does not fall back to the central memory. With [your own GitHub App](getting-started.md#your-own-github-app), Manki mints no memory token from it either: pass `memory_repo_token` the same way.

Create the memory repo with a first commit. Manki creates the repo's folder with its first write:

```bash
gh repo create <owner>/review-memory --private --add-readme --description "Review memory for Manki"
```

Then point `.manki.yml` at it:

```yaml
memory:
  enabled: true
  repo: "<owner>/review-memory"
```

## How memory works

- **Fix rate**: On each merge, one JSON row per PR is recorded. The central memory keeps one row per PR, so a run that records a PR again replaces its row. A memory repo of your own appends it as a line to `metrics/fix-rate.jsonl` in the repo's folder. It counts the posted findings by outcome per severity, first reviewer and category (the `counts` field), and per severity, check status, tool evidence, category, effort, evidence and judge check (the `calibration` field, where `hadEvidence` says whether the finding cited evidence and `judgeChecked` whether the judge tried to refute it), plus the `class`, `group` and `configDigest` of the PR's last review round, so fix rates compare per class and group. `mankiVersion` is the lowest Manki version of the rounds it counts, left out when a round has none. Each posted finding gets one outcome, the first of these that holds. A finding raised again in a later round counts once, by its latest copy. That holds under another title too, when the round record links the copy to it, by the same thread or by the finding it restates, or when the earlier copy ended as restated or its thread was moved to the new one:
  - `fixed`: the latest round that judged its thread found it addressed, Manki accepted a `Fixed` answer to a reply in it, or for a warning listed in a review body, a later round found it fixed.
  - `deferred`: Manki filed an issue for it from its `Create an issue for this` box, in its thread or in a review body, or accepted a deferral with its `Agreed` answer, such as one that names the tracking issue.
  - `dismissed`: Manki withdrew it with its `Withdrawn` answer, or recorded a dismiss from `/manki dismiss` or the Dismiss box. A warning listed in a review body counts when someone with write access dismissed it with `/manki dismiss` in a PR comment. It also counts when a person resolved its thread without a fix. A resolve counts as without a fix only when GitHub confirms the resolver in `author_clear_role`, the finding is no blocker, security finding or tool alert, its lines did not change before the merge, its issue box is not ticked, and nobody replied in the thread, so no reply can claim a fix.
  - `changed`: its lines changed before the merge without any of the above. A reformat or an unrelated edit next to the finding counts here, never as fixed.
  - `unanswered`: its lines did not change, and it has an open thread without a reply, or it was listed in a review body and nobody dismissed it or asked for an issue.
  - `unknown`: anything else, such as a reply Manki did not settle, a resolve that does not count as without a fix, a ticked issue box with no issue yet, or a finding whose code since its round could not be compared.

  Manki's answer counts only on a thread that is resolved, by Manki or by a person, and only its latest settling answer since Manki last reopened the thread. A `Fixed` answer on a blocking thread that stays open settles nothing, so a later round's verdict decides it.

  The switch to the token service's store does not import the old central `metrics/fix-rate.jsonl` files. Central calibration starts with no history and builds it up as PRs merge. Repos with their own `memory.repo` keep their history.

  Each row carries `"format": 2`. A line written before Manki counted these outcomes has no `format`, and counts `fixed`, `dismissed` and `untouched` by the old rules, where any change to a finding's lines counted as fixed. Whether a resolve counted is decided with `author_clear_role` at the base branch commit GitHub recorded for the PR, which is from before the merge. A PR that changes the setting is therefore counted under the old value. It is recorded whenever `memory.enabled` is true. To read the totals of a memory repo, run `npm run fix-rate-report -- <path to fix-rate.jsonl> [more paths]` in a manki checkout, which prints one markdown table per dimension, and the lines without `format` in tables of their own under "Old format", so no table mixes the two.
- **Fix-rate calibration**: At the start of each round Manki reads the newest 500 fix-rate rows and works out how often posted findings of each class were fixed. Only rows with `format` count, so a change to a finding's lines alone is never read as a fix. A class is the severity and the first reviewer's model, plus the category once that finer class has 20 posted findings. The round record stores the class and its fix rate in the `calibration` field of each posted blocker, warning and note, except a security finding or a tool alert. It sets `wouldLower` when the class has at least 20 posted findings and fewer than 30% of them were fixed, and the record's `meta.calibrationLowered` counts those findings. Manki only measures this for now: no grade, posting or approval changes. Without rows, or when they cannot be read, the round records nothing.
- **Memory replay**: To see what the rules of the coming memory would do before any of it acts, run `npm run memory-replay -- <owner/repo> [--last <n>] [--no-calls]` in a manki checkout. It reads the round records and threads of the last `n` merged PRs (100 by default), oldest first, and only reads from GitHub. The merge of each PR writes decisions and facts. A decision comes from a warning or note that a person with write access dismissed, in its thread or, for one listed in a review body, with `/manki dismiss` in a PR comment, as Manki's dismiss record names them, that Manki withdrew citing lines on such a person's reply, or whose thread was resolved without a fix as `dismissed` above describes. A fact comes from the reason and the cited lines of such a withdrawal, and of each refuter's answer that settled any round's copy of a finding, read at that round's commit and counted once. A withdrawal's text and cited lines, and the person whose reply it settled, all come from Manki's one settling answer and the reply its record names, and a withdrawal whose record names no reply in the thread gives nothing. The reply record names the PR head Manki read when it answered (`head`), and a withdrawal's cited lines are read at that head. A record written before Manki stored the head does not name it. Manki answered on the PR head at the time, which is the thread's commit or a commit that descends from it, so such a withdrawal gives a fact only when its cited lines are the same at the thread's commit, each commit of the PR that descends from it, and the last head. It then gives none when the PR's commit list does not hold the thread's commit, when GitHub may list only some of the PR's commits (250 or more), or when a force push dropped some. A blocker, a security finding or a tool alert gives no fact, as the store refuses them. A fact that cites several places is left out and counted in the report. An entry's lines, and the two lines on each side that `hashCitedLines` covers, must be unchanged at the merge commit, whitespace aside. Each round sees only what the PRs merged before it started wrote. For a round without its run time, that is before the PR's round before it ended. A decision is a candidate for a posted warning or note of a later round on its lines, while those lines are unchanged at the round's commit. A security finding, a tool alert, a blocker posted as a warning for lack of proof and a finding a refuter checked are never candidates. The `dedup` model (`--model` sets another) then answers whether both describe the same defect, and only a yes hides. With `--no-calls` the replay makes no model call and lists the candidates instead. A finding that touches several decisions counts once, and is hidden when any of them is the same defect. When the call fails, the round's candidates count as unchecked, never as kept. Each hidden finding is scored `harm` when it was fixed, deferred or confirmed by a refuter in a later round, `benefit` when it was dismissed, and `unknown` otherwise. A finding counts once per PR in the totals, as `harm` when any round's score is. A GitHub read that fails other than with a 404 stops the run, since the review code would read it as no access, no thread or changed lines. A PR with a round record that could not be read, code that could not be compared, or a commit GitHub no longer has is named in the report as read in part, and a round on such a commit is left out. For facts, it reports the rounds that would carry them, the facts the finders get (at most 8 and 1,200 tokens, from the files the round changed or its uses outside the diff reached) and the judge gets (at most 3 per finding and 800 tokens), their tokens at about 4 characters each, and how many facts were void because their lines changed. `--clear-role` sets the `author_clear_role` a resolve is read with (`maintain` by default), and `--bot` the login of the app that reviewed (`manki-review[bot]` by default).

## Facts in shadow mode

After grading, Manki checks active facts for the files the round reviewed and the declarations and uses listed outside the diff. It matches paths and globs against those files, looks for whole symbol names in the diff and the listed uses, and includes repo-wide facts. It follows renames in the PR. A file-scoped fact needs its file to exist at the PR head. For any fact with citations, Manki looks for the nearest match to the saved hash at the head, including when the cited lines moved. It leaves out a fact if its file disappeared or its cited code changed.

File and symbol matches come before repo-wide facts, then higher scores and more recent use come first. Manki applies the same budgets as memory replay, estimating one token per four characters. Finders share up to 8 candidates within 1,200 tokens. The judge gets a list of candidates for the findings it graded, up to 3 per finding within 800 tokens in total, counting each fact once. Only when verified facts exceed the finder budget can one call on the `dedup` model rank them. It can only reorder the candidates. If the call fails, Manki keeps the original order. Incomplete rounds skip the call.

The [round record](how-reviews-work.md#round-records) keeps IDs under `memory.facts`. The `considered` list includes matches before validation and `voided` lists those that failed it. The `finder` and `judge` lists show what would fit, with estimates in `finderTokens` and `judgeTokens`. The `overCap` count covers valid facts outside the finder budget. The `calls` count covers ranking attempts, with usage under `memory_facts`. The `sent`, `citedByFinder` and `citedByJudge` lists stay empty. No candidate earns a hit or a score change.

The shadow pass has at most 2% of the elapsed review time, capped at 5 seconds and the time left in the round. Reads, validation and ranking share that budget. If a read fails or the budget runs out, the review continues without the fact record. A record too large to post can also leave out `memory.facts`, with the omission listed in `meta.omitted`.

## Memory entries

Manki stores entries at merge, as **Saved at merge** below describes, and on `/manki remember`, as [Remembered facts](#remembered-facts) says. Only facts are candidates during PR reviews.

An entry is a **decision** or a **fact**. A decision says that a person with write access dismissed one warning or note on specific lines as intended. It will be able to hide the same finding on the same unchanged lines. A fact is something reviewers should know, such as "the input is already checked in `parse.ts:40`". It only informs and never hides anything.

Each entry holds one short sentence (`text`), the maintainer's own words (`words`), its scope, the cited file and lines with a hash, the finding's `category`, the finding's severity for a decision, its sources (the thread or comment URL and who decided), a `score` that starts at 2, `hits`, `last_hit`, `created_at`, the time of the newest merge it was checked against (`checked_merge_at`) and a status, `active` or `retired`. The hash covers the cited lines and two lines on each side with all whitespace removed, so a reformat keeps it and an edit changes it.

**Scope.** Where a memory starts decides what it covers:

- A line thread ties it to those lines and their hash. A decision always has this scope.
- A file thread ties it to the file.
- A comment in the PR conversation gets a scope inferred from its words and the PR's files: a path glob for a file, folder or module, which must match a file of the PR, or a symbol, which the words must name. It is repo-wide only when the words name no code. At most 20 repo-wide facts stay active, and past that the one unused the longest is retired.

**Write-time check.** Code refuses a memory from a blocker, a security finding or a tool alert, and one from a person without write access, which it checks through the GitHub API. It also refuses cited lines that are not in the repository. Then one call on the `dedup` model writes the sentence, infers the scope of a PR conversation comment, and compares the memory with at most 10 existing entries that code picks: those on the same lines, in the same file, on an overlapping scope, and the repo-wide facts. The model's answer decides what happens:

- **Same**: the memory merges into the existing entry. Its score rises by 1, the new source is added, and the more precise sentence is kept. A merge needs the same kind and the same scope on the same place, so it never widens a scope, and decisions merge only on the same lines with the same hash. Otherwise the memory is kept beside the existing entry.
- **Contradicts**: the older entry is retired and the new one is written.
- **Related**: both are kept.

A failed or unclear check saves nothing. Secret values are redacted from the sentence, the words and the source before the entry is written.

**Saved at merge.** When a PR is merged and memory is on, Manki saves the decisions and facts the [memory replay](#how-memory-works) describes, with the same rules and the same code. A PR closed without a merge saves nothing. A decision comes only from a dismiss, a `Withdrawn` answer or a resolve without a fix, never from a changed line, a ticked issue box or an open thread nobody answered. Each entry is anchored at its place in the merge commit and goes through the write-time check above, which confirms through the GitHub API that the person it is credited to has write access:

- A decision is credited to the person who dismissed it, whose reply Manki withdrew it on, or who resolved its thread. Its words are that reply's text, and empty for a dismiss or a resolve. A warning listed in a review body has no thread, so its decision anchors at the commit of the round that listed it last and has the PR as its source. Manki's answer to its `/manki dismiss` records who sent it. An answer from before Manki recorded that names nobody: the warning still counts as `dismissed`, but gives no decision.
- A fact from a withdrawal is credited to the person whose reply Manki withdrew on. A fact from a refuter's answer is credited to the person who merged the PR, with the PR as its source. A merge by an app or by a person without write access therefore saves no refuter fact. The fact's sentence goes to the check as what Manki established, never as anyone's words.
- Only a fact that cites one place is saved, and the same lines cited twice count as one place. An entry goes inactive only when its own lines change, and entries cannot be tied together. A fact that also states something about a second place would stay active after that place changed, so it is left out and counted as `multi_place`.

Entries are saved one at a time, so each is compared with the ones saved before it. A failed save of one entry logs a warning and the others are still saved. When the `dedup` model has no client, or the records of the merge cannot be read or were read only in part (as the replay's read in part describes), nothing is saved and a warning says why, since an outcome that could not be read may be the one that rules an entry out. The merge's fix-rate row lists what happened in `memory`: the entries `written` and `merged`, each with its id and kind, the ones `refused` with the reason (`failed` for a save that failed, `multi_place` for a fact citing several places), and `skipped` with the reason nothing was saved.

**Where entries live.** The token service keeps a public repo's entries. A repo with its own `memory.repo` keeps them in `entries.json` in the repo's folder, which holds the id the next entry gets so no id is used again. That file keeps at most 200 active decisions and 300 active facts, retiring the ones unused the longest past that, and drops an entry 30 days after it was retired.

## Remembered facts

`/manki remember <fact>` saves a fact reviewers should know, such as "`parse` never gets empty input, since `main` checks it". It works for someone with write access, which Manki checks through the GitHub API, and is credited to the author of the comment. Anyone else gets an answer that only people with write access can save memory. An edited comment runs the command only when its author edited it, so a writer's edit never saves another person's words as the writer's. For a fact, Manki never reads a file that `closed_paths` closes, including a file the PR moved out of a closed path, the same as a review. The check does not see the names of those files either. A fact is refused when a word of it is the path of such a file, also in markdown, URL-encoded, after a `:` or at the end of a link or a longer path, or is the path or file name of a closed file of the PR, both names of a rename included. A word without a `/` or a `.`, such as `credentials`, counts only when it names a closed file of the PR, since it may be an ordinary word. This holds wherever the fact is posted, and a fact posted in a thread on such a file is refused too. A closed file's name inside a longer name, such as `secret.ts` inside `mysecret.ts`, does not count. The full path of any closed file in the repository at the commit the fact is read at is caught whatever characters it holds, as long as it has a `/` or a `.`. A closed path that does not exist at that commit, or that GitHub leaves out of the listing of a very large repository, can be missed when its name holds a character that separates words, such as a comma, or a space that only a wildcard of the `closed_paths` pattern covers. Manki reads the first 4,000 characters of a fact. An inferred glob can still cover a closed file, such as `src/*.ts` covering a closed `src/keys.ts`, which exposes nothing, since a review never reads that file. Memory must be on (`memory.enabled`). The fact goes through the write-time check above, and where the command is posted decides its scope:

- In a review thread on lines, the fact is tied to the lines of the thread's first comment and their hash, at the commit that comment is on. An outdated thread ties it to the lines it was posted on. A thread on a file, or on a range of lines that starts or ends on lines the PR removed, ties it to the file.
- In the PR conversation, the check infers the scope from the words and the PR's files: a path glob that matches a file of the PR, a function or type the words name, or the whole repository only when the words name no code. At most 20 repo-wide facts stay active.
- On an issue there are no PR files, so the fact is tied to a function or type the words name, or to the whole repository.

A remembered fact ends with its scope: when the hash of its lines changes, when its file is gone, or with `/manki forget`. Other code its words mention does not end it.

Manki answers with the saved sentence, its scope and `/manki forget <id>` to remove it. When the fact says the same as an existing entry, the answer says it was merged into that entry. When saving it retired other entries, as a contradicted entry or past the cap of repo-wide facts, the answer names them. When nothing was saved, the answer says why. Saved facts are used once memory is switched on.

`/manki forget <id>` retires the entry with that id, for someone with write access, under the same rule for edits. A Forget this learning box on an older message names no entry, so it answers with how to name one. A failed save or removal answers that it failed and logs the reason as a warning.

## Keeping entries current

On a merge into the default branch, Manki checks entries tied to files the PR changed, even if the PR had no review rounds. It reads each file at most once per commit. A matching hash follows moved lines and renames, keeping the entry's ID, score and sources. A file-wide entry follows a rename too. Manki removes the entry if the file is gone or the cited lines no longer match anywhere in the file, and the default branch still had them in the commit before the merge commit. Otherwise it keeps the entry, such as a fact remembered on lines that only an open PR has. After a merge that rebased several commits, that can also keep an entry whose code is gone. A failed read leaves the entry alone. Manki skips closed paths, both sides of a rename across one, and entries created or renewed after the merge. A merge into any other branch runs none of this, since an entry it would move or remove can still match the default branch.

Merges count in the order they were merged, not in the order their jobs run. Each check stores the pull request's merge time in the entry's `checked_merge_at`, also when the code is still in place, so a merge writes once for each entry tied to a file it changed. The store leaves an entry alone when a newer merge has checked it, so a rerun or a late job of an older merge cannot move or remove it. A rerun of the newest merge still checks entries its first job missed. An entry without `checked_merge_at` counts as never checked.

**Use and score.** Memory runs in shadow mode. A candidate, a match or a hash mismatch at the PR head earns no hit and changes no score. No round hides a finding or sends a fact, so there are no use outcomes to count yet.

The counter rules count at most one outcome per entry per merged PR. A decision earns a hit when it hid a finding and no later round raised that finding again and confirmed it. A fact earns a hit when it was sent and a finding or answer cited it and the outcome confirmed it. Each hit updates `last_hit` and raises the score by one. A contrary outcome takes precedence, lowers the score by one and leaves the hit count and time alone. A score of zero removes the entry. Counter changes share one write, in batches of up to 100 at the token service. Merging another source renews `last_hit` without recording a hit.

**Duplicate checks.** The first PR merged into the default branch in a week starting Monday UTC can compare up to five pairs. Weeks without such a merge, reruns and runs that cannot establish the first merge from the 300 most recently updated closed PRs into that branch skip the pass. The check runs outside reviews. No eligible pair means no model call for cleanup.

Manki compares entries of the same kind and scope that the write-time check could merge. Decisions must cite the same lines and hash. Each entry appears in at most one pair, and the newer entry must have just one source so a single merge can carry it across. One `dedup` call per pair can choose the more precise of the two stored sentences or flag a contradiction. Manki checks both entries again before writing. A duplicate adds its source to the older entry before the newer one is retired. Those writes are separate, so a failed retirement can leave both active. A contradiction retires the older entry. An unclear answer changes nothing.

When the merge produces a fix-rate record, `memory.usage` gives the model calls for duplicate checks and entry writes, the failed calls, the estimated cost in US dollars and the number of successful calls without a price.

**Expiry.** The token service checks daily. It retires facts unused for 90 days, enforces the caps of 200 decisions and 300 facts, and purges entries retired for 30 days. Decisions have no time limit. With `memory.repo`, reads leave expired facts out and the next entry write records their retirement. Entry writes also enforce the caps and purge old retirements.

## Review memory token

Needed only for your own memory repository in `memory.repo`. The central memory needs no token, and a `memory_repo_token` without `memory.repo` is unused. This is a fine-grained PAT scoped to the memory repo only.

1. Go to [github.com/settings/personal-access-tokens/new](https://github.com/settings/personal-access-tokens/new)
2. Configure:
   - **Token name**: `manki-memory`
   - **Expiration**: 1 year (or your preference)
   - **Repository access**: "Only select repositories" > select your memory repo (e.g., `<owner>/review-memory`)
   - **Permissions**: Repository permissions > **Contents** > Read and write
3. Generate and copy the token
4. Add as a repository secret, and pass it to the action as `memory_repo_token: ${{ secrets.REVIEW_MEMORY_TOKEN }}`:
   ```bash
   gh secret set REVIEW_MEMORY_TOKEN --repo <owner>/<repo>
   ```

A GitHub token cannot be limited to one folder, so this token writes every repo's folder in the memory repo. Any workflow that holds it can change the memory of every repo there, for example the fix-rate history of another repo. Share one memory repo only between repos you trust alike. Per-round state lives on the PR, in each review's [round record](how-reviews-work.md#round-records), not in the memory repo.
