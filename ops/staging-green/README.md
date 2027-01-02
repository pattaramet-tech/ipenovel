# Private Staging Green

This definition is for cold starts from a **halted** simulation. It deliberately blocks an unattended restart if the review is missing, older than five minutes, invalidated by a write, or if a scheduler grant is already present. It does not issue grants. It is unsuitable for an active scheduler deployment.

## Operator prerequisites

- Verify the target app independently. Pin an existing prebuilt Linux Node 24 image with GREEN_REPOSITORY and GREEN_DIGEST (64 hex characters, digest only). Supply GREEN_SHA from the reviewed build provenance. Match the image to the exact main-bound release and verify the effective entrypoint after platform processing.
- Package `dist` (including public assets and migrate.mjs), package.json, locked runtime dependencies including mysql2, drizzle SQL and metadata, scripts/lib/databaseIdentity.mjs and ops/staging-green under /app. Do not inject a loader from writable storage. Check the previous stage-runtime loader's required bindings independently before promotion. The application must run with HOME=/root. No host port or route is declared.
- Verify GREEN_STAGING_NETWORK is an existing isolated network with the Staging DB and no access to unrelated resources. Confirm native volumes, local filesystem, one Linux host, both app IDs, the active proxy's route owner, a retained verified rollback image and a single owner of notification tasks. No automatic or preview deployments.
- Use existing Staging bindings only. Do not print rendered configuration or put values into a repository. The deployment operator must separately check the completeness of session, authentication and other app bindings. No .env file is needed.
- Freeze writes before the snapshot and keep them fenced through boot and the final independent check. Take a consistent SQLite online snapshot and verify a separate readback. Verify owner, vote choices, policy, all events and the exact delta from halting. Record any displaced events in the archive. Confirm the legacy worker is idle and fenced. Approve lease-table creation separately if it is absent.

## Review input

A separate trusted operator must publish a root-owned regular file named `halted.json` on the read-only review mount, never via an app request. It must not be writable by group or others. Keep the proof directory empty. Hash raw bytes with SHA-256 in lowercase hex. For structured data use UTF-8 JSON.stringify in the indicated query order without extra whitespace.

| Field | Required value |
| --- | --- |
| version, scope, checkedAt | 1, production-staging, current Unix milliseconds |
| revision, serverHash, runnerHash | Exact Git SHA and hashes of dist/index.js and dist/migrate.mjs |
| boot, database, settingsHash | Linux boot ID, independently verified DB identity fingerprint and hash of exact SPORTS_SIM_SETTINGS bytes |
| dev, ino | Decimal strings from the canonical halted SQLite file, regular file with a single link |
| archiveVerified, archiveHash | true after independent readback and a digest of the archived evidence retained outside this mount |
| reviewHash, votes, voteHash | Hash of the row selected as id,body,policy from sport_review, full count and hash of trial.seed.votes |
| eventsHash | Hash of all 500 rows in sport_events ordered by id, columns id,at,actor,kind,match_id,stamp |
| journalHash | Hash of ordered rows from __drizzle_migrations as arrays of string id, string created_at and hash |
| allowNewLeaseTable | true only when sport_scheduler creation is explicitly authorized |

The archive attestation depends on a trusted external writer. The app cannot independently reconstruct the pre-halt archive. The journal comparison is intentionally exact. Review any historic differences before approval. The existing startup runner still runs after successful preflight. A matching journal alone cannot prove that legacy schema bridges will make no changes.

## Verification and recovery

Run `node --test ops/staging-green/compose.test.mjs` for offline rendering checks. Run full qualification on isolated synthetic databases before considering a release. An exit code of 78 indicates a rejected preflight. Keep traffic on Blue and investigate the reported phase. Verify the actual mounted database, readiness, revision and financial evidence independently before changing any route. On conflict, keep writes fenced and scheduler stopped. Restore the previously verified Blue route only under the approved rollback plan. Do not replay writes or restore over a live database automatically.

## Building and qualifying the image

Use a clean export of the exact reviewed revision as the Docker context. Run from the repository root. This Dockerfile uses package.json's pinned pnpm, a frozen lockfile and production dependencies in the runtime stage. Build only for the target architecture verified for Staging. Never use the workstation's repository root as a build context if it has extra files in allowed source directories.

```sh
docker build --file ops/staging-green/Dockerfile \
  --build-arg GREEN_SHA="$GREEN_SHA" \
  --build-arg VITE_PAYMENT_QR_IMAGE_URL="$APPROVED_PUBLIC_QR_ASSET" \
  --tag ipenovel-green:local .
node ops/staging-green/verify-image.mjs "$(docker image inspect --format '{{.Id}}' ipenovel-green:local)" "$GREEN_SHA"
node --test ops/staging-green/compose.test.mjs
```

The QR asset is public client configuration. A synthetic URL is acceptable only in an isolated rehearsal. Supply no credentials at build time. Review analytics and other public UI settings before building a release. The Dockerfile does not import any settings or startup code from a mutable volume.

The local verifier uses disposable containers without networking or host mounts. It checks direct static imports of the built server, migration runner and guard, and rejects a default boot that does not fail closed. It does not execute a database migration. A real app boot with both database engines, role checks, lease handover and rollback is still required. Run only with permission to create and remove the test containers.

Record the exact immutable image reference from the target registry independently of the local image ID. A user-supplied build argument and the image label are consistency checks, not proof of provenance. Require CI evidence linking the clean source tree, commit and image digest. A local image that includes uncommitted changes is never eligible for deployment.

## Pull request evidence

The full gate exercises development middleware on loopback with
`node --import tsx ops/staging-green/check-development.mjs`. The separate
Green job builds the checked commit using a synthetic public QR URL, verifies
the image ID and revision, checks the packaged preflight against source, and
expects blocked startup for missing configuration, missing mounts, a released
stop and each enabled automation switch. These checks use no database or
mounted app data. Inspect both files in the `green-proof` artifact. The job
does not publish an image. Its local image ID is not a registry digest or a
rollback reference.

## Optional NQA history review

The base file has no NQA audit directory. A healthy sports startup does not
prove the admin run history is available. The optional second Compose file
`compose.nqa-readonly.yaml` adds read-only access to the existing
`admin-runs` subdirectory for private qualification. It disables NQA
writeback and the private inference bridge. It grants no scheduler rights.

Use this layer only after confirming that the approved Staging volume has
the expected directory directly below its root and the Compose implementation
retains the subpath and read-only options. Stop on a mismatch. Never expose
the entire parent, initialize an empty history, or import a runtime loader
from the shared mount. Confirm the application can read a known synthetic
run for its owner and cannot retrieve it as another actor. Run the offline
checks with `node --test ops/staging-green/compose.test.mjs`.

This layer is for review while writes are fenced. Jobs that persist new runs
need a separately qualified single writer. Verify actual runtime bindings,
OAuth, session continuity and the intended writable audit path before any
traffic change. Do not print resolved Compose configuration or copy secret
values into files.
