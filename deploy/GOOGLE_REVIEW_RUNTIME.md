# Fellowship Google review runtime

Deployment authorized by Alan after merging PR 25. Application revision:
`55a8c4d59812b250cc8c701e0b8123d26b88e2ca`. This service is separate from Edge Bot.

| Setting | Verified value |
| --- | --- |
| Railway project | `balanced-wisdom` / `a0aba7ca-b8ca-4f3b-ae84-ede3da27e496` |
| Environment | `production` / `2470e235-d7b4-42c4-8f11-3ac9cff3b953` |
| Service | `fellowship-google-review` / `a93256f5-8950-4bcc-a774-375de33a9a55` |
| Deployment | `a068e996-72a9-4beb-940e-e0892184c7cb` |
| Image digest | `sha256:bac2cfc0e6bf608a2020d7fe3573275bdfa4e00cb0cb4085e33d4be373f84f9f` |
| HTTPS | `https://fellowship-google-review-production.up.railway.app` |
| Volume | `fellowship-google-review-volume` / `f7c7caae-6705-4f62-8b2a-8d32442d7b76` |
| Volume capacity / mount | `5000 MB` / `/data` |
| Database | `/data/reviews.sqlite`, uid/gid `1000:1000`, mode `0600` |
| Replica / sleep | One replica, `sleepApplication=false` |
| Health | `/healthz`, 360-second startup allowance, port 8080 |
| Restart policy | `ON_FAILURE`, five retries |
| Reviews | `REVIEW_ENABLED=false`; no Google inference or notifications enabled |
| Initial repository allowlist | `acedge123/edge-bot` |
| Authentication | Dedicated `REVIEW_API_TOKEN` generated privately in Railway |

## Actual build configuration

Railway rejects opting new services into `railway.json` / `railway.toml` Config as
Code. The merged package still contains `railway.json` as a legacy settings
reference, but this service uses explicit Railway settings instead. It is not
configured for automatic GitHub deployment.

The upload contains the exact tracked contents of
`services/google-review-worker/` at the merged application revision, with only
the unsupported `railway.json` metadata omitted. Source files, Dockerfile and
lockfile are unchanged. The standalone upload root is **`/`**; Dockerfile path
is **`Dockerfile`**. Do not set the monorepo `/services/google-review-worker`
root on that standalone upload. A future direct GitHub monorepo connection must
instead use the appropriate repository subdirectory and direct build settings.

The first two deployments failed before running application code because the
upload root and retained service root disagreed. The successful deployment above
uses the corrected explicit `/` root. Do not replay the failed artifacts.

## Volume permissions and process identity

Railway mounts volumes owned by root, masking the directory ownership created
in the Docker image. `RAILWAY_RUN_UID=0` allows this narrow startup command to
set ownership on **this service's own `/data` directory**, then drop uid/gid
before importing the application:

```sh
node -e 'const fs=require("node:fs");fs.chownSync("/data",1000,1000);process.setgid(1000);process.setuid(1000);import("./dist/src/main.js")'
```

Live `/proc/1/status` confirms all real/effective/saved uid/gid fields are 1000.
The application runs as `node`, not root. Do not remove the ownership bootstrap
without proving the mounted volume remains writable on a fresh container.

## Acceptance and remaining gates

Live deployment checks: public HTTPS health returns 200 with `enabled=false`;
unauthenticated API returns 401; authenticated outbox returns 200 and no jobs;
authenticated submission returns 503 while reviews are disabled. A controlled
service restart preserved a non-sensitive volume probe and the readable SQLite
database; the probe was then removed. HTTPS and authenticated API checks passed
again after restart, with zero review jobs. The service has
its own durable SQLite volume and no Google model credential was injected by the
deployment. Existing Edge Bot, webhook, Lovable MCP and AIdan service deployments
were left unchanged.

Skydive must configure the verified GCP project/location, exact `GOOGLE_MODEL_ID`,
one supported Google authentication method and explicit current token rates on
**this service**, following
[the worker handoff](../docs/FELLOWSHIP_GOOGLE_REVIEW_WORKER.md). A project-id
environment variable was present at runtime, but model access and service-identity
authorization have not been established. A developer's GCP login is insufficient.
Never copy Workspace delegation or broad Edge Bot credentials into this service.

Keep reviews disabled until the approved live canary. Deployment alone does not
connect the existing ticket queue, start the Fellowship delivery bridge, or make
an offline Eldric session available. Live Google → actual ticket → Eldric
acknowledgement remains a separate acceptance gate.
