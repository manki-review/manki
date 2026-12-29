# Measuring structural search memory

`npm run --silent ast-memory` compares both structural search modes of the same release build on a generated Rust repository. It uses no model, credentials, external repository or review data.

* `baseline` selects the inline parser with `--inline-search`.
* `worker` exercises the shipped search process. It serializes searches and yields between batches of 512 KiB so the runtime can release native trees. A server starts a worker only for its first structural search. When consecutive requests from one session name the same path and language, the worker can check up to eight patterns in one pass. The queue waits up to eight milliseconds to collect them. A pattern at its match limit returns immediately. The worker retires after two seconds idle, when a scan finishes at 220 MiB RSS or more, or when its last outstanding request is cancelled. Cancelling one pattern leaves the other requests in its batch running. A path error by itself keeps the worker available. The worker has a 1 MiB V8 semi-space. These settings allow native trees to be released between batches. A single dense file can still exceed the recycling threshold during parsing.

The script builds a temporary release with `npm run build` and checks that the worker bundle exists. The temporary release runs outside the checkout without `node_modules`. The script exercises `dist/mcp-server.js` and the legacy `dist/index.js mcp-server` entry.

## Run on Linux

Use a quiet, disposable Linux host with Node 24, npm, tar and ample memory. Start with a small input. A full baseline can retain several GiB per server. Keep a hard memory limit on the experiment and watch the job from outside. Avoid shared review runners.

Run `npm ci` with development dependencies once on the target platform. This setup may use the network. Keep the npm cache. The benchmark uses `npm pack --offline` and Manki's digest checks to unpack the pinned parser and grammars into a private temporary directory. Missing archives fail setup. All servers and workers share those verified files. The benchmark blocks fetches during searches.

For an isolated run, execute these commands from a clean checkout of the commit to measure. The example uses Docker with a local Node image. Only dependency installation needs connectivity. The image contains the selected tracked files and the npm cache. Record the commit and image ID with the results.

```sh
set -eu
git rev-parse HEAD
context=$(mktemp -d)
git archive HEAD package.json package-lock.json tsconfig.json src scripts rules | tar -x -C "$context"
docker build -t manki-ast-local -f - "$context" <<'EOF'
FROM node:24-bookworm
USER node
WORKDIR /home/node
COPY --chown=node:node . .
RUN npm ci --no-audit --no-fund
ENTRYPOINT ["npm","run","--silent","ast-memory","--"]
EOF
rm -rf "$context"
docker image inspect manki-ast-local --format '{{.Id}}'
docker run --rm --init --network none --memory 8g --cpus 4 manki-ast-local \
  --files 24 --lines 80 --bursts 2 --servers 2 > smoke.jsonl
docker run --rm --init --network none --memory 8g --cpus 4 manki-ast-local \
  --pairs 2 > bursts.jsonl
```

Increase the memory allowance before increasing `--servers` or `--lines`. For a dense workload try `--files 12 --lines 1000`. For a longer growth check use `--bursts 10`. Keep failed runs and their stderr separate. A killed process can leave incomplete JSONL. Check the exit status, the expected summaries and the job's memory events before using a result.

## Read the measurements

The default is one comparison, one server and three bursts on that same server, with 483 files of 90 functions each. Each burst waits for one `missing_call($A)` search, then submits five together with one ordinary file read. The read latency is reported separately as `readMs`. Multiple servers run concurrently. `--pairs` repeats with fresh servers and reverses variant order every other comparison.

* Each burst reports elapsed milliseconds and each request's latency by server in submission order, including queueing. The first burst includes first parser use. Startup and shutdown times are separate. The client applies the CLI stale interval to every request as a conservative deadline.
* Every 50 ms the driver sums RSS for the servers and their descendants in the same sample. It excludes itself. `descendantsAtPeakBytes` is the workers' contribution at the combined peak. `workerPeakBytes` is the largest direct child in any sample. Shared pages count more than once. Sampling can miss short peaks. Check `missed`, `maxGapMs` and `childSamples`. A worker run with no observed children cannot establish a memory saving. `averageBytes` and `gibSeconds` use trapezoidal integration between samples.
* Each summary gives nearest-rank median, p95 and maximum, plus last minus first burst peak and ending RSS. Compare complete series for continuing growth. Compare the same entry, workload and pair across variants. For savings subtract candidate bytes from baseline bytes and divide that difference by baseline bytes for the fraction saved.
* The script hashes the full MCP results in request order, including error flags, step notices and truncation. Probes check a match in the last file, ordered matches, oversized files, a pattern valid in only one language, malformed patterns, both output limits, path refusal and exhausted steps. A mismatch, unexpected error or timeout fails the command. All summaries must have the same digest.

Use small runs to find regressions. For a decision, collect at least 50 matched comparisons across representative workloads and expand noisy groups. Require repeatable reductions in total peak and sustained memory, stable repeated bursts, identical work and no latency regression or new deadline misses. A synthetic search benchmark alone cannot establish full review timing, review quality or safe cancellation in a deployed client. Keep the production path unchanged until those checks also pass.
