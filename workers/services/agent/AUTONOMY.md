# Agent execution and verification

A turn can contain several model decisions and multiple queue segments. The model chooses the next action. The Worker limits tools to authorized definitions, validates whole batches, journals execution, and checks the evidence before accepting a final answer.

## How the loop works

1. The first request can include general analysis, planning, research and artifact tools alongside domain-specific tools. The router fits their schemas within the model's context budget. The model can call `load_tools` to change its working set. Discovery grants no permissions.
2. The Worker identifies common requested outputs. For example, a quote with an automatically calculated total defaults to an XLSX workbook if no output format is specified. A request for an explanation or a choice of formats does not impose a file requirement. Plans can declare additional requirements through `plan_tasks.deliveryGoals` when the user has specified them. A plan cannot remove an existing requirement.
3. The next model decision sees tool results, remaining requirements and previous failures. A short promise to start, a failed operation, an unfinished plan or a missing receipt can trigger another decision. The Worker withholds tentative success text when a check is pending. A recoverable error is eligible for review regardless of the answer's length. An unchanged failed script is never run automatically as part of review.
4. New verified receipts count as progress. The Worker persists format requirements and accepted formats alongside existing delivery counts. It replays receipts during queue recovery. An interrupted write without a confirmed outcome stays blocked. Previous documents can be reopened using the primary file's attachment ID, subject to the normal owner check.
5. User cancellation, a real missing input, approval, credit checks, subrequest limits and no-progress limits can interrupt execution. The existing `AGENT_EXEC_AUTO_CONTINUE`, `AGENT_EXEC_REVIEW_LIMIT`, `AGENT_EXEC_FAILURE_LIMIT` and `AGENT_EXEC_MAX_SEGMENTS` settings still apply. A review can consume another model request. Verified progress is tracked independently of repeated failures.

## What is verified

- The ledger tracks XLSX, CSV, TSV, DOCX, PDF and HTML outputs. Python receipts must match a saved artifact by attachment ID and size. Inline artifacts count only for text formats that support inline delivery.
- When requested, the Office check reads actual worksheet XML for formulas and Word body XML for native table cells. The decompressed XML budget is 16 MiB. Failed Python checks withhold the batch before upload. Managed Word generation may already have stored the attachment when the check runs. Only passing files appear on the card.
- These structural checks cannot establish that every formula, value or layout is correct. The model should reopen files, compare against inputs, compute independent totals and inspect previews when relevant. Plain text and creative quality still rely on model judgment.

## Runtime compatibility

For Responses endpoints, native items are used when the same endpoint supplies a complete matching sequence with encrypted reasoning. The official OpenAI endpoint and explicitly enabled endpoints request encrypted items. Set `nativeToolHistory` per model in `AGENT_MODEL_CONTEXT` to opt in to typed function calls even without a reasoning item. Set it to false for a text-only gateway. For example, merge the following fields into the existing model map.

```json
{"example-model":{"nativeToolHistory":true},"legacy-model":{"nativeToolHistory":false}}
```

The native sequence is transient. A change of model, provider or base URL, invalid pairing, changed arguments, insufficient space or rejection by the endpoint falls back to text. Compatibility retries resubmit the inference request only. Chat Completions keeps its existing protocol.

For multi-step Python work, update the [sandbox](../../../code-sandbox/README.md) and Agent Worker together. Deploy the gateway notice translation with the normal gateway release. No schema migration is needed. The scratch directory is optional, short-lived and private to a single run. Saved attachments are the durable boundary between user turns.

## Offline checks

From the Workers root run `pnpm check`. From this directory run `pnpm eval:offline` for scripted model decisions with local D1 fixtures. With the Python sandbox dependencies and httpx installed, `pnpm run test:autonomy-sandbox` also runs the real sandbox HTTP handler, runner and Office readers. It uses scripted model responses and in-memory uploads. It checks that a static quote is withheld, the same draft reopens in a new Python process, and only the corrected workbook is delivered.

Before drawing conclusions about production quality, compare the same tasks with the same model, effort, inputs and permissions. Measure verified completion without another user prompt, false success, recovery from failed steps, duplicate writes, time and cost per accepted result.
