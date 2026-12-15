# Passage search evaluation

This is a fixed, offline retrieval check for the Projects search command. It uses a temporary Lens project populated from public files in this checkout. It reads no operator questions, conversations, local projects or customer documents.

## What the set measures

`cases.json` fixes 20 queries and 23 source excerpts. Each question has one graded answer. The excerpt key resolves to a repository path, inclusive line range and SHA-256 of those lines joined by LF without a final newline. If lines move, the loader accepts only a unique byte-identical relocation. Changed text requires a reviewed fixture update.

| Category | Evidence |
| --- | --- |
| Exact ticket references | Writing checks, Jobs availability and first-visit setup in the public contracts |
| Renamed concepts | Jobs and its earlier Loops route, with a checked-in navigation test |
| Paraphrases | Page review, draft recovery, long ticket updates, file checks and decision continuity |
| Cross-repository dependencies | Lens setup and the editable Egregore runtime and provider paths |
| Older releases | Four-tab preview settings, shipped v1 comment storage and historical decision controls |
| Public example | The Agent identities question table in the author guide |

The example question is reproduced from the guide. Other queries express documented support scenarios in fresh wording or use an existing identifier. The prompts are curated. Older-release and dependency cases test retrieval of documented facts. They do not measure access to a historical index or traversal into another repository.

Each excerpt becomes one Markdown passage with line wraps and heading or bullet markers removed. The example table stays intact to check the answer row. The fixture includes distractors and no query text is added to indexed documents.

## Run

From the repository root, validate source pins with the standard library. No Lens import is involved.

```sh
python3 -I -B scripts/nerve-search-eval/corpus.py
```

For the lexical baseline and missing-provider check, run the isolated test launcher.

```sh
scripts/test-python -q -s scripts/nerve-search-eval/test_benchmark.py
```

For the paired run, supply an existing local MiniLM snapshot. The evaluator verifies the tokenizer and safetensors digests before use. No download, executable model file or external embedding provider is involved.

```sh
snapshot="$HOME/.cache/huggingface/hub/models--sentence-transformers--all-MiniLM-L6-v2/snapshots/c9745ed1d9f207416be6d2e6f8de32d1f16199bf"
python3 -I -B scripts/nerve-search-eval/corpus.py --model-dir "$snapshot"
scripts/test-python -q -s scripts/nerve-search-eval/test_benchmark.py \
  --nerve-model-dir="$snapshot"
```

The isolated Python interpreter needs the local tokenizer and NumPy. If NumPy is already installed in a separate environment with the same Python ABI, supply its absolute site-packages directory with `--nerve-numpy-dir`. The benchmark appends this directory only while importing NumPy. No dependency is installed.

## Interpret the output

Look for the one-line JSON record beginning with `NERVE_SEARCH_EVAL`. Trials follow the order in `cases.json`. The paired run keeps the corpus, project, access scope and question order fixed. Exact ticket IDs must retain the lexical ordering. Hybrid mode must actually run on other questions. The baseline-only run labels the hybrid score unmeasured.

- **Hit@5** measures the share of questions whose expected passage appears among the first five results. **MRR@5** gives credit for higher placement. A miss scores zero.
- **Graded relevant fraction** divides the number of expected passages returned by all citations returned. Other passages are ungraded and may still be useful. Inspect the returned keys and missed queries before drawing conclusions.
- **Exact source fraction** measures citation integrity separately from relevance. A wrong project, path, source hash, line or byte range fails the run. Stable document, revision and block identities must survive repeated hits across modes.
- **FTS build time** includes parsing, stable identity assignment and a committed cold index. The first ungraded request in each mode is timed separately. Hybrid startup includes model initialization and the first vector build. Median and nearest-rank p95 measure the 20 subsequent end-to-end command calls in milliseconds.
- **Peak memory** is the Linux process high-water mark in KiB, including pytest and the bridge. Both rankings run in one process, so the later peak includes the earlier baseline. FTS bytes measure the committed SQLite cache.

This small check can expose regressions. It cannot establish production-scale latency, guarantee answer quality or prove coverage of every release.
