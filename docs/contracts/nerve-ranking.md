# Local passage ranking

T-1138 · Phase 4.3 · Projects owns this optional read-only stage of C45
passage search. The ordinary document query remains unchanged.

## Authority and provenance

The caller admits the project, caller, sources, audience and release
before ranking. It supplies an opaque scope key, a ranked BM25 list of
block IDs and the authorized ID-to-text mapping, including table labels
and heading context. The ranker can only reorder or select supplied IDs.
It cannot open a file, follow a relationship, decide whether evidence
is verified or manufacture a citation. The caller resolves each hit from
the same authorized snapshot and checks the source revision before display.
Evidence links use the project's verified coverage receipts.

## Operator choice

Only an absolute host environment path in `LENS_PASSAGE_MODEL_DIR` can
enable the local encoder. A page, plugin or query cannot choose a path,
model name or endpoint. Version 1 supports only the exact tokenizer and
safetensors bytes of all-MiniLM-L6-v2 snapshot
`c9745ed1d9f207416be6d2e6f8de32d1f16199bf`. Check size and SHA-256
before parsing either file. Use the optional local NumPy and tokenizers
packages. Never fetch, import model code, unpickle or call a remote API.

CPU inference uses unpadded BERT inputs, up to 256 tokens from the first
4,096 characters, six attention layers, the tanh approximation to GELU,
mean pooling and unit normalization. Cache up to 2,048 vectors in process
by the digest of the complete supplied passage and the caller's scope.
Query text is transient. A cache hit never confers access or supplies a
block ID. Removing or replacing the files invalidates provider reuse.

## Retrieval

An explicit lexical search reports `bm25`. An unavailable local model,
missing dependency, bad output or more than 512 passages returns the
original BM25 results and reports `bm25_fallback`. Never rank an arbitrary
prefix as though semantic coverage were complete. In `hybrid` mode combine
the two orderings with reciprocal rank fusion. Reject low-confidence
semantic-only matches. Exact Board references stay lexical and cannot
be displaced by similar-looking identifiers. Identical text on separate
blocks retains separate identities.

If every candidate matches a multiword query, reduce the keyword weight
in rank fusion. A shared page title can otherwise put a heading above
the paragraph that answers the question. Keep the lexical order as the
fallback when there are no semantic matches.
