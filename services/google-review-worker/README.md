# Fellowship Google review worker

Code and setup: [operator handoff](../../docs/FELLOWSHIP_GOOGLE_REVIEW_WORKER.md).

This is a standalone service, not part of the OpenClaw image or process. It accepts
trusted, redacted PR packets; calls a configured Google Cloud model without tools;
and persists findings for Fellowship to deliver to YouTrack and Eldric.

```sh
npm ci --ignore-scripts
npm test
```

Tests include a complete local HTTP/CLI flow with controlled Google, GitHub,
YouTrack and Eldric substitutes. They use no live credentials or paid inference.
The live acceptance procedure in the operator handoff remains a deployment gate.

Build the service image with this directory as its Docker build context:

```sh
docker build -t tga-google-review-worker .
```

Do not point the existing Edge Bot service at this Dockerfile.
