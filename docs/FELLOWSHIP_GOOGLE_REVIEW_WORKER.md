# Fellowship Google second-opinion review worker

Tracking: [TGEBOT-19](https://youtrack.thegig.agency/issue/TGEBOT-19).
Source: `acedge123/edge-bot`, `services/google-review-worker/`.
Starting base: `ae42601` on `main`. Implementation PR 25 was merged and Alan
subsequently authorized deployment. The dedicated service is now deployed with
reviews disabled; see [actual runtime settings](../deploy/GOOGLE_REVIEW_RUNTIME.md).
The implementation does not enable a listener or alter OpenClaw.

## Architecture and ownership

Complexity: **Complex** (credentials, billing, concurrency and delivery).
The architecture separates packet validation, application worker, durable
repository, Google adapter, HTTP admission and coordinator-side delivery.

```text
Fellowship / existing trusted PR queue coordinator
  → capture GitHub PR base/head, complete patches, CI evidence, acceptance/context
  → submit redacted packet to the dedicated Railway review service
  → SQLite job + spend reservation on its own persistent volume
  → Google Cloud GenerateContent (one bounded request, no tools)
  → validate findings and persist result + outbox
Fellowship delivery bridge
  → recheck GitHub base/head
  → post exact-SHA findings on the matching YouTrack ticket through Repo C
  → read comment back and persist its id
  → explicitly dispatch a message to the active Eldric session
  → persist dispatch receipt
Eldric
  → read the ticket, independently verify/dispose findings and record test evidence
  → retain existing QA veto; Alan retains release authority
```

The Google process receives **no GitHub, Repo C, YouTrack, Slack, Workspace or
Fellowship credentials**. No model tools, shell, retrieval, grounding, continuations
or model-controlled URLs exist. The coordinator keeps its existing permissions;
no ticket state changes or approvals are performed by this integration.

The current local comment feed is not a reliable Eldric notification mechanism:
it has author filters and ignores some automation. Comments begin with
`Fellowship automation:` to avoid recursion. Delivery explicitly uses
`fellowship send SESSION Eldric ...` after comment readback. A dispatch receipt
means the command succeeded, **not that Eldric read or accepted the findings**.
Eldric's own ticket response is the final acknowledgement in live acceptance.

## Skydive: credential and Railway handoff

Google Argon is a remote model; the worker uses the Google Cloud API, not a local
model installation. Confirm the exact project, model and endpoint Skydive tested.
Google's [Argon guide](https://docs.cloud.google.com/gemini/platform/models/guides/gemini-4-argon)
documents `gemini-4-argon` through GenerateContent and ADC or supported API-key
authentication. There is no model fallback or provider substitution here.

For setup or future recreation (current deployment is already provisioned):

1. Add a **new** Railway service, suggested name `fellowship-google-review`, in
   `balanced-wisdom`. Keep `edge-bot` and the existing webhook/queue service intact.
2. Use repo `acedge123/edge-bot`, approved commit. New Railway services reject
   legacy Config as Code, so apply build/deploy settings directly instead of
   selecting `railway.json`. The current CLI deployment uploads the standalone
   service contents with root `/` and Dockerfile `Dockerfile`; see the runtime
   record. If later connecting GitHub directly, use the monorepo service directory
   and verify the actual Docker context in the build log before promotion.
3. Use **one replica**, disable service sleep/serverless mode, and attach a new
   dedicated persistent volume at `/data`. A 5 GB initial volume leaves room for
   retained packets/results; measure actual growth. Do not mount Edge Bot's volume.
   Verify the non-root application can write the mounted directory (uid 1000).
   Railway's root-owned volume requires the narrowly scoped ownership/drop-user
   startup command documented in the runtime record. Do not broadly expose the volume.
4. Start with `REVIEW_ENABLED=false`. Health check `/healthz` (360-second startup
   allowance for recovery of a crashed owner's lease); port supplied by
   Railway (default 8080). Prefer private networking. A public endpoint, if needed
   for local Fellowship, requires HTTPS and the dedicated bearer token. No raw
   packets or findings are returned by the health route.
5. Set the following **names**, with values entered privately in Railway:

| Variable | Purpose / owner |
| --- | --- |
| `REVIEW_API_TOKEN` | New random secret, at least 32 characters; shared only with trusted coordinator |
| `REVIEW_ALLOWED_REPOSITORIES` | Explicit comma-separated `owner/repo` allowlist; begin with one canary repo |
| `REVIEW_DATABASE_PATH` | `/data/reviews.sqlite` |
| `GOOGLE_CLOUD_PROJECT` | GCP project whose model access and billing Skydive verified |
| `GOOGLE_CLOUD_LOCATION` | Verified endpoint location; `global` is the documented default |
| `GOOGLE_MODEL_ID` | Exact callable model; `gemini-4-argon` only if verified |
| `GOOGLE_CREDENTIALS_JSON` | Optional Railway secret containing a dedicated service-account JSON; project must match |
| `GOOGLE_APPLICATION_CREDENTIALS` | Alternative: path to a privately mounted ADC credential config, including verified federation |
| `GOOGLE_API_KEY` | Alternative only if verified to work on this Google Cloud endpoint; restrict appropriately |
| `GOOGLE_INPUT_USD_PER_MILLION` | Current input rate, explicitly verified before enabling |
| `GOOGLE_OUTPUT_USD_PER_MILLION` | Current output rate **including thinking**, explicitly verified before enabling |
| `REVIEW_ENABLED` | Change to `true` only at the approved canary gate |

Choose **one** authentication method. Use a dedicated model-invocation identity;
do not reuse Edge Bot's Google Workspace delegation identity/private key. Do not
paste any secret in the ticket, PR, packet, chat, logs or this document.
Use least-privilege model invocation permissions for the selected GCP project.
Federation is an option only after the external issuer and trust configuration
are verified; this change does not establish that trust.

Service limits are in [.env.example](../services/google-review-worker/.env.example):
90-second timeout; 64 KB total packet; 8,192 maximum generated tokens; one active
review; 100 queued jobs; 20 attempted reviews/day; $1/job and $10/day conservative
reservations. These are pilot limits, not a blanket spend approval. Confirm them
with Alan before enabling. Required rate settings prevent silently assuming prices.
Reservation uses request bytes plus overhead as an input-token upper estimate,
plus the complete output allowance. It is retained even after failure. This is
an application budget, not a provider billing guarantee; record actual usage and
returned model version, and compare with GCP billing during the canary. Railway
CPU, memory and volume charges are separate; measure the pilot before sizing.

## Coordinator connection and automatic handoff

This PR supplies the client/bridge, but **does not modify or deploy the existing
hosted MCP/ticket queue**. Its source/handler contract was not located in this
checkout. Integration is through the API below; do not claim that existing ticket
events already enqueue Google reviews. Wire one approved review-ready event per
PR candidate in the coordinator, or begin with explicit submissions.

On the Fellowship host, install/build this package and use the existing GitHub
read access plus shared Repo C YouTrack helper. Coordinator-only configuration:

| Variable | Value / purpose |
| --- | --- |
| `REVIEW_WORKER_URL` | Dedicated service HTTPS URL, or its private Railway URL from a hosted coordinator |
| `REVIEW_API_TOKEN` | Same dedicated service token |
| `REVIEW_YOUTRACK_HELPER` | Absolute path to the existing Repo C wrapper accepting `ACTION --params-json JSON` |
| `REVIEW_FELLOWSHIP_SESSION` | Confirmed active Fellowship session containing Eldric |
| `REVIEW_DELIVERY_OWNER` | Stable unique coordinator identifier, 16–80 letters/digits/hyphens |

The known local helper is
`/Users/rastakit/tga-workspace/tools/youtrack-via-repo-c.js`. A hosted coordinator
must use a compatible hosted Repo C adapter, not this Mac path. The Google image
does not contain `gh`, `fellowship`, or the Repo C helper; delivery belongs on the
coordinator/Fellowship host. Pin the active session per project; do not send client
findings to an arbitrary or stale session.

From `services/google-review-worker`, after credentials are configured privately:

```sh
# Capture criteria/context from trusted, reviewed files; redact before submission.
npm run client -- packet OWNER/REPO PR_NUMBER TICKET criteria.txt packet.json context.txt
npm run client -- submit packet.json
npm run client -- status JOB_ID
npm run client -- deliver JOB_ID
# Optional persistent delivery bridge, installed/enabled only at approved cutover:
npm run client -- watch
```

`packet` uses read-only GitHub APIs. It checks PR base/head again after capture;
rejects more than 100 changed files, missing/truncated/binary patches, incomplete
CI listings and oversized packets. It does not fetch source context automatically:
include the applicable repository instructions and relevant surrounding code in
the reviewed context file. Google cannot fetch missing context. Secret scanning
is a tripwire, not a complete detector; the trusted coordinator owns redaction.

`watch` drains up to 20 results each pass, every 30 seconds. It is not enabled by
this change. With a local Eldric session, dispatch waits while the Mac is offline;
Google results remain durable in Railway. Hosted Google execution alone does not
make Eldric's local session available while asleep. For an entirely hosted QA
loop, separately design/authorize a hosted Eldric consumer with its own receipt.

## API and state contract

All `/v1/*` calls require `Authorization: Bearer REVIEW_API_TOKEN`.
Callers are trusted internal coordinators, not tenants or browsers.

| Method/path | Contract |
| --- | --- |
| `POST /v1/reviews` | Packet object, returns `{job, duplicate}`; 202 new / 200 same packet |
| `GET /v1/reviews/:id` | Status, exact candidate, result and receipt; excludes input packet |
| `POST /v1/reviews/:id/cancel` | Cancel queued/running job; abort is best effort at Google |
| `GET /v1/outbox` | Up to 20 current completed job identifiers lacking dispatch receipt |
| `POST /v1/reviews/:id/delivery-claim` | `{owner}`; serialize delivery with 120-second lease |
| `POST /v1/reviews/:id/delivery-step` | `{owner, step: "comment" or "notification"}`; durable intent, returns `{first}` |
| `POST /v1/reviews/:id/receipt` | `{owner, commentId, notification: "pending" or "dispatched"}` |

Packet fields: `repository`, `pr`, `ticket`, full `baseSha`, full `headSha`,
`candidateAt` (GitHub PR `updated_at` in milliseconds), `acceptanceCriteria`,
`files: [{path, patch}]`, `context`, `ciEvidence`. Review schema has `summary`,
`limitations`, and at most 12 findings with `severity`, `path`, added-line `line`,
`title`, `scenario`, `evidence`, `confirmingTest`, `confidence`. Findings must anchor
to an added line; pure deletion/binary changes need separate Eldric review. No
finding is a release approval. Tests are supplied evidence, never model execution.

Identity: repo + PR + base/head + configured model + prompt version. Reusing an
identity with changed packet contents is a conflict, not a new charge. There is
no force-rerun endpoint. Newer candidates supersede older results; out-of-order
older candidates are rejected. Jobs queued for over 24 hours expire. Google HTTP
errors, incomplete output, invalid locations and uncertain requests are terminal;
there is no automatic generation retry or continuation. Retry safe reads/submits
with the same packet. Do not change a model/prompt just to bypass an uncertain job.

The single-instance SQLite lease prevents overlapping replicas; after a crash,
in-flight jobs become `unknown`, not automatically retried. Restart can wait up
to five minutes for a crashed owner's lease to expire. Keep the Railway volume
on the single service. Back up the database with SQLite's backup mechanism or a
consistent volume snapshot, including WAL handling; do not copy only the live
main file. Packets/results are retained for diagnosis and deduplication. At
10,000 jobs admission stops; establish an approved archival/retention policy
before a wider rollout. This pilot does not silently delete review evidence.

Delivery has the same conservative rule. A unique comment marker and readback
recover a lost response after a successful comment write. If a prior write has
no verifiable comment, or a notification's outcome is ambiguous, automatic resend
stops and the job remains in the outbox. Investigate the marker/comment and
Fellowship session; an operator can record a verified dispatch receipt using the
API. Never mark `dispatched` just to clear the outbox. No exactly-once receipt
can prove a human or agent read the message; require Eldric's ticket response.

## Verification and live acceptance gates

Automated tests use real local HTTP sockets, subprocess CLIs and physical SQLite
files, with **controlled substitutes** for Google, GitHub, Repo C/YouTrack and
Fellowship dispatch. They cover:

- Complete packet → queue → Google-shaped REST request/validated result → ticket
  write/readback → explicit Eldric dispatch → durable receipt, with repeat delivery.
- Concurrent duplicate submissions; conflicting packets; newer/older commits;
  cancellation; timeout; restart after dispatch; exclusive lease; daily budget.
- Authentication, allowlist, size/secret validation, invalid model findings,
  incomplete model output and no hidden provider retries.
- Lost comment response reconciliation, ambiguous notification without duplicate
  dispatch, and stale GitHub candidate blocking delivery.

GitHub CI also builds the standalone non-root Docker image and boots it with reviews
disabled. No paid Google call or production notification runs in CI.

**Live acceptance is not completed by those tests.** After approved service setup
and Skydive's credential entry, the release owner must verify:

1. Disabled service health, mounted-volume write and persistence through redeploy;
   service isolation, single replica and sleep disabled.
2. One small approved canary PR/ticket with a known defect, repository allowlist,
   current model/rates and approved maximum spend. Submit once; verify returned
   model, usage and no credential exposure. Confirm ADC/API permissions with the
   actual service identity (a successful developer CLI login is insufficient).
3. Run `deliver` against the verified canary ticket/session. Read the actual
   YouTrack comment and receipt; confirm the message appears in Eldric's session.
   Have Eldric respond on the ticket, accepting/rejecting the finding with evidence
   on that exact SHA. Preserve comment id, session, candidate and response links.
4. Repeat the submit and delivery: one model attempt, one ticket comment and one
   dispatch. Push a newer canary commit and verify stale results cannot notify.
5. Stop/restart around an in-flight canary and verify `unknown` without a duplicate
   call; interrupt delivery and verify receipt reconciliation. Test provider denial
   with a controlled denied identity/config, never by displaying secret values.
6. Enable one review-ready event in the existing queue and the delivery bridge.
   Verify automatic arrival end to end, including Eldric's acknowledgement. Keep
   the queue hook disabled until these receipts exist. Broader rollout needs its
   own approval and client-code sharing/data handling review.

Observe `/healthz`, restart counts, `startup_failed`, `worker_blocked`,
`review_failed`, old queued/running jobs and old outbox items. A healthy service
does not prove reviews or notifications work; alert separately on failed/unknown
jobs and undelivered results. This PR does not provision those external alerts.
Rollback: disable new submissions/queue hook, set `REVIEW_ENABLED=false`, stop the
delivery bridge and preserve the volume/evidence. In-flight requests may already
be billed; do not replay them during rollback.
