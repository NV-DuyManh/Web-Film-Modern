# Account security rollout

## Current status

The implementation is staged. Production account flags and the private backup
workflow are not enabled. The live Firestore rules inspected on 2026-10-09 still
allow public root-collection reads and writes; nested WatchProgress remains
restricted to its authenticated owner. No production accounts have been migrated
and no new rules have been published.

On 2026-10-10 the authorized CLI session was refreshed. Administrative RunQuery
and transactional reads still returned `RESOURCE_EXHAUSTED: Quota exceeded`.
One-shot Listen snapshots returned fresh root records, but the protected
WatchProgress group returned permission denied. An explicitly incomplete,
AES-256-GCM encrypted local backup now contains 39 production records: 17 Users,
9 Subscriptions, 9 RentMovies and 4 Deposits. Recovery into a separate local
`demo-mfilm-private-restore` namespace verified every nested field of all 39
records. A second private local copy and checksum comparison succeeded. No
credentials or backup payloads were committed to Git. The missing scope is
recorded in the encrypted manifest; this snapshot cannot authorize migration.

Never mark this rollout complete until the full protected-data backup, migration,
rules and production login checks succeed. In particular, successful realtime
catalog reads do not prove transactional account operations are available.

The movie-edit form now loads actor/author/character choices from the public
catalog cache and only subscribes to already-selected entities. It no longer
starts three full collection listeners whenever that form opens. This reduces
one known source of reads; it does not establish the source of every historical
read or eliminate the current quota restriction.

Admin retains the existing password reveal control. Original passwords are
encrypted with AES-256-GCM in a separate server-only collection; scrypt digests
check logins. A verified current administrator may decrypt a selected password,
and the server records an audit entry. Normal sessions, comment avatars and the
admin directory exclude passwords. Losing the recovery key loses decryptability.

PayPal remains the owner's demo. There is no new provider secret requirement or
real payment verification. Demo rental, subscription and deposit records are
marked `paymentMode: demo`, use server product prices and bind transaction IDs to
the account/product. Repeated approvals cannot grant twice. Rentals last 30 days.
This endpoint intentionally grants simulated access; it is not a commerce API.

## Activation order after quota permits reads and writes

1. Keep `VITE_SECURE_ACCOUNTS_ENABLED` and `SECURE_ACCOUNTS_ENABLED` disabled.
   Refresh the authorized Firebase CLI session. Run
   `node scripts/accountBackupLocal.mjs`. A quota error stops the rollout.
   Keep the encrypted snapshot and `private-backups.local/recovery-key.local.json`
   outside Git; keep a second private copy. Do not regenerate encryption keys
   after accounts have been prepared.
   If complete export is unavailable, `--save-incomplete` preserves accessible
   root records with `complete: false` and explicit omissions. Such files are
   diagnostic recovery snapshots and must never be passed off as full backups.
   To verify an encrypted file locally, run `scripts/verifyPrivateBackupLocal.mjs`
   with `--backup=private-backups.local/<file>.encrypted.json` while the Firestore
   emulator is running on `127.0.0.1:8089`. Incomplete verification additionally
   requires `--verify-incomplete`, is confined to a demo emulator namespace, and
   does not change the incomplete status.
2. Configure Vercel server-only `ACCOUNT_ENCRYPTION_KEY`, `PRIVATE_BACKUP_KEY`
   and `CLOUD_WORKER_TOKEN` from the recovery file. Retain the existing Firebase
   Admin certificate variables (`FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY`,
   `FIREBASE_PROJECT_ID`). Never prefix these secrets with `VITE_`.
3. Publish the transitional `firestore.rules` and verify client access to the
   account credential, email and directory collections is denied. Then run
   `node scripts/prepareAccountsLocal.mjs --apply --backup=<snapshot file>`.
   This prepares encrypted credentials, bounded directory shards and public
   profiles while retaining legacy password fields for the old client. Finish
   the cutover promptly to close access to the legacy Users collection.
4. Set server `SECURE_ACCOUNTS_ENABLED=true` and client
   `VITE_SECURE_ACCOUNTS_ENABLED=true`; deploy. Add the same worker token as a
   GitHub Actions secret. Check the new login and authenticated worker token
   before closing rules. Do not print custom tokens in diagnostics.
5. Publish `firestore.secure.rules` using a dedicated rules config (the emulator
   test config must not be used for production). Verify anonymous Users and
   credential reads are denied. Existing browser sessions may need a reload.
6. As verified admin, call the paged `migrate` action until `complete=true`.
   This removes remaining plaintext fields while preserving recoverable
   passwords and current account data. Check regular login, Google login,
   administrator reveal, blank-password edits, paginated profiles and workers.
7. Set repository variable `SECURE_ACCOUNTS_ENABLED=true`. The scheduled encrypted
   backup runs daily at 02:47 Vietnam time and keeps artifacts seven days.
   Run it once and verify recovery privately before calling backups operational.

## Free plan and backup boundaries

No billing plan upgrade, paid managed backup or TTL feature is enabled. Backup
reads share the existing background quota budget. An export is capped at 5,000
private documents and 3.8 MB of encrypted API response; exceeding either limit
fails visibly instead of publishing a partial snapshot. Extend to streamed,
partitioned exports before growing beyond these limits. Film metadata is covered
by the existing public catalog snapshots, not this private export.

Account read reductions remove the global Users listener in secure mode: regular
visitors load their profile, public comments load only requested public avatars,
and admin loads a directory of at most 256 shards plus the visible page's full
profiles. This cannot bound all project reads or prove the cause of the historical
19 million reads; console traffic, old clients and other queries still count.

## Validation

The temporary automated test harnesses and emulator configurations have been
removed during repository cleanup. Before activating secure account rules,
validate account isolation, access denials, admin reveal, backup recovery,
concurrent playback, offline retry, logout and seek-backwards in an isolated
environment. Keep production data separate from validation fixtures.

UI checks used a synthetic 90-second video on localhost: admin login/reveal,
directory phone search, server switching, reload/resume and a 390-pixel viewport.
No real money was transferred. A real phone and production end-to-end checks are
still required after activation.

## Release notification email

Release email stays off until both the account cutover above and the release-mail
configuration are active. In GitHub Actions, set repository variables
`SECURE_ACCOUNTS_ENABLED=true` and `RELEASE_MAIL_ENABLED=true`. The existing
`CLOUD_WORKER_TOKEN` must match the server setting. The email step runs on the
scheduled episode sync on `main` and skips dry runs.

On the production server, configure `RELEASE_MAIL_ENABLED=true`,
`RELEASE_MAIL_START_AT` (the UTC activation timestamp, after the secure rules
cutover), `RELEASE_MAIL_DAILY_LIMIT` and `RELEASE_MAIL_ROLLING_LIMIT`. The rolling
limit covers any 31-day billing cycle. Choose both limits to leave capacity
for password recovery and other transactional email. Set
`EMAILJS_NEW_MOVIE_TEMPLATE_ID` and `EMAILJS_NEW_EPISODE_TEMPLATE_ID`. Both can
point to the same template. The worker shares the existing server-only
`EMAILJS_SERVICE_ID`, `EMAILJS_PUBLIC_KEY` and `EMAILJS_PRIVATE_KEY` settings.
The template takes `mfilm_release`, `mfilm_new_movie`, `mail_title`, `to`, `to_email`, `user_name`,
`movie_name`, `episode_number`, `release_date`, `movie_banner`, `watch_url`
and `preferences_url`. Use the preferences link so recipients can change
their email preferences.

New movie email is opt-in on the profile. Episode email follows the existing
favorites list and can be turned off there. The existing admin form continues to
send browser email when it adds an episode. Those records carry no worker
marker, so activation cannot replay them. The worker handles episodes created
by sync and import jobs. It spaces provider requests,
uses the existing Firestore background budget, and records counts and an event
ID in the workflow log. Persistent cursors and delivery receipts live under
`ReleaseMail/private`. Review receipts in state `unknown` or `claimed` against
provider history before any manual resend. A timed-out or interrupted attempt
can have been accepted, so the worker holds these receipts and resumes the queue.
