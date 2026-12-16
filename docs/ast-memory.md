# Measuring structural search memory

`npm run --silent ast-memory` compares the current MCP server with two experiments for [#2161](https://github.com/manki-review/manki/issues/2161). It generates its own Rust repository. It uses no model, credentials, external repository or review data.

* `baseline` runs the unchanged search.
* `search` starts a parser process for each search.
* `batch` also replaces that process before the next file would bring the batch over 2 MiB of source. This limits source bytes per process. Parser memory can be much larger.

The script builds temporary release directories with `npm run build`. Only a temporary copy of the server changes, at the parser call and its error handling. The server still walks the tree, checks paths, reads files, counts steps, orders results and limits output. Each candidate processes one search at a time per server, like the synchronous baseline. It sends one file at a time and receives at most the remaining matches, with just their line and first 200 characters. A worker failure fails the search.

Both releases run outside the checkout without `node_modules`. When the build produces `dist/mcp-server.js`, the script exercises that entry first and `dist/index.js mcp-server` second. Earlier builds run only the latter. Use the same source revision for each comparison and repeat on the combined revision when testing a helper change.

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

The default is one comparison, one server and three bursts on that same server, with 483 files of 90 functions each. Each burst waits for one `missing_call($A)` search, then submits five together. Multiple servers run concurrently. `--pairs` repeats with fresh servers and reverses variant order every other comparison.

* Each burst reports elapsed milliseconds and each request's latency by server in submission order, including queueing. The first burst includes first parser use. Startup and shutdown times are separate. The client applies the CLI stale interval to every request as a conservative deadline.
* Every 50 ms the driver sums RSS for the servers and their descendants in the same sample. It excludes itself. `descendantsAtPeakBytes` is the workers' contribution at the combined peak. Shared pages count more than once. Sampling can miss short peaks. Check `missed`, `maxGapMs` and `childSamples`. A worker run with no observed children cannot establish a memory saving. `averageBytes` and `gibSeconds` use trapezoidal integration between samples.
* Each summary gives nearest-rank median, p95 and maximum, plus last minus first burst peak and ending RSS. Compare complete series for continuing growth. Compare the same entry, workload and pair across variants. For savings subtract candidate bytes from baseline bytes and divide that difference by baseline bytes for the fraction saved.
* The script hashes the full MCP results in request order, including error flags, step notices and truncation. Probes check a match in the last file, ordered matches, oversized files, a pattern valid in only one language, malformed patterns, both output limits, path refusal and exhausted steps. A mismatch, unexpected error or timeout fails the command. All summaries must have the same digest.

Use small runs to find regressions. For a decision, collect at least 50 matched comparisons across representative workloads and expand noisy groups. Require repeatable reductions in total peak and sustained memory, stable repeated bursts, identical work and no latency regression or new deadline misses. A synthetic search benchmark alone cannot establish full review timing, review quality or safe cancellation in a deployed client. Keep the production path unchanged until those checks also pass.
