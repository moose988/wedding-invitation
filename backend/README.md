# Photo Bucket backend (one shared stack, many buckets)

One CloudFormation stack hosts every photo bucket: one DynamoDB table, one private S3 bucket, one HTTP API, and one
backup bucket in a second region. Buckets are records and key prefixes, created through the API. Nothing is deployed per
event. The design and the alternatives are in [`docs/adr/0001-shared-photo-bucket-backend.md`](../docs/adr/0001-shared-photo-bucket-backend.md).
The old single-event stack (`flo4boqpu9`) is separate and untouched. No data is copied across. Its template is at commit `f44748f`.

| What | Where | Limit |
| --- | --- | --- |
| Photos (max 2560 px JPEG) and thumbnails | S3 `pbs-<stage>-...`, `buckets/<id>/photos/...` (versioned, private) | `limitBytes` per bucket, chosen by an admin from 15, 20, ... 50 GB; demos 1 GB |
| Unfinished uploads | same bucket, `incoming/<id>/...`, expire after 1 day | Not counted until committed |
| Records and counters | DynamoDB `pbs-<stage>`, partition `BUCKET#<id>` (PITR on) | |
| Backups (same dimensions, JPEG quality 80) | S3 `pbs-<stage>-backup-...`, `buckets/<id>/backup/...`, backup region (versioned) | No budget: every photo is backed up, none skipped |

`src/sizes.mjs` has no imports and can be mirrored by the frontend: the allowed sizes and
`estimatePhotos(gb) = floor(gb * 1024 / 3 * 0.8)`, which assumes about 3 MB a photo less a 20% margin. It is an estimate
for people. Only bytes are enforced, and a photo's bytes are its image plus its thumbnail.

## Deploy the stack

Needs the AWS CLI signed in, Node 22, any S3 bucket in the target region for packaging, and an SNS topic with a confirmed subscriber in that region. The topic is required, because every alarm notifies it.

```bash
export PACKAGE_BUCKET=my-deploy-bucket
./deploy.sh <admin-uid[,uid2]> https://weddinginvitaion-b4f36.web.app eu-north-1 eu-west-1 <alarm-sns-topic-arn>
```

1. Before the first deploy, check the account's Lambda concurrency quota. The default throttle (1500 rps, burst 3000, set from the AWS load test) needs roughly 200 to 450 concurrent functions; 1,000 is enough. `PhotoPurgeFunction` reserves 20 of them. Parameters `ApiRateLimit`, `ApiBurstLimit` and `BackupMaxConcurrency` adjust it. The API function is deliberately not reserved.
2. Copy the printed `ApiUrl` into `photo-bucket/config.js` (`API_URL`).
3. The CSP in `firebase.json` allows `eu-north-1`. For another region, change both the `*.execute-api.<region>` and `*.s3.<region>` entries.

Re-running `deploy.sh` is safe at any time.

**If the first deploy fails:** the table, photo bucket, backup bucket and secret use `RetainExceptOnCreate`. A rollback of their very first creation removes them, since they cannot hold data yet, and `deploy.sh` deletes a stack left in `ROLLBACK_COMPLETE` before trying again. Once a deploy has succeeded they are retained like `Retain`, and `deploy.sh` turns on table deletion protection. Protection is not in the template, because a protected table would block exactly that rollback. **Always deploy with `deploy.sh`**, or turn on protection by hand afterwards. The guest-token secret is generated once by the stack and survives redeploys. Rotating it signs out all guests of all buckets and detaches them from their photos.

`ADMIN_UIDS` is the only list of platform admins. Find a Firebase UID in Firebase Console, Authentication, Users. Owners are stored per bucket and changed through the API.

## Who can do what

Full routes, shapes and errors are in the API contract given to the UI builders. In short:

- **Guests** need no login. They mint a token bound to one bucket and only see and change their own photos.
- **Owners** manage buckets they are linked to: details, pause, all photos.
- **Admins** also create buckets, set size, change owners, freeze, delete, see backups, and list and restore deleted photos.

## Deleting

| Who or what | Effect | Undo |
| --- | --- | --- |
| Guest deletes or replaces their own photo | **Permanent at once**: original, thumbnail, all S3 versions and the backup copy are purged, quota released, no record kept | None |
| Customer or admin deletes a photo | Hidden and quota released. An audit record keeps photo id, name, contributor, who deleted it and when. The backup copy is kept until the bucket is deleted | Admin restore, for as long as the bucket exists |
| Admin deletes a bucket (`DELETE /b/<id>?confirm=<id>`) | Closed at once. A sweep within 5 minutes removes every object, version, backup and record | None |
| Demo expires (an admin picks 6, 12, 24, 48, 72 or 168 hours at creation, default 24) | API answers 410 at once. A sweep within 15 minutes removes everything | None |
| Non-demo bucket passes its date | Nothing. Admins see `overdue: true` from 48 hours after the end of the event date (UTC) | |

Those three deletions are the only ways a backup is removed. No lifecycle rule or TTL touches backups or audit records.

- **The restored photo is the quality-80 backup copy**, not the original. Quota is charged for that copy, and it keeps its thumbnail, which is retained for this purpose.
- **A customer deleting a photo with no backup yet** loses nothing. The original stays in place until the backup function has made the copy, then it is hidden. Until then restore answers `BACKUP_NOT_READY`. A backup that keeps failing keeps the original indefinitely, and shows in the counts below.
- **The original of a customer-deleted photo** expires 30 days after being hidden, under the main bucket's noncurrent-version rule. After that the backup is the only copy.
- **A guest delete while a backup is running** cannot leave a copy. The backup function checks after writing and purges its own copy. If it dies first, a short-lived tombstone item (bucket, photo id and upload id only) makes the admin sweep repeat the purge 5 to 10 minutes later. The same sweep finishes a first purge that failed.

The API role cannot delete versions. A guest delete invokes `PhotoPurgeFunction` synchronously with only a tombstone id; that function reads the table to check the tombstone exists and no live photo or audit record owns the upload, and its rights are limited to photo, incoming and backup keys. The API can only reach it by first removing the record, and the `PhotoPurgeVolumeAlarm` watches the volume. The demo sweep's role still reaches only `demo-*` keys, so it cannot touch another bucket whatever its code does. Table, buckets and the secret are retained if the stack is deleted after a successful create, and the table has deletion protection on.

## Backups

Each commit copies the photo into place, S3 tells the backup queue, and the backup function writes the copy. Copies stay until one of the deletions above. Five failures move the message to the dead-letter queue and raise the `BackupDlqAlarm` alarm. Every photo records `backupState` (`pending`, `failed`, `done`), and the unfinished ones are indexed.

```text
GET  /admin/backups            failed count across all buckets, and per bucket
GET  /b/<id>/backups           pending, failed and unbacked counts for one bucket, deleted photos included
POST /b/<id>/backups/redrive   re-sends up to 50 unbacked photos; pass nextCursor back until it is null
```

If the DLQ holds messages, fix the cause, then either use the re-drive above or move them back:

```bash
aws sqs start-message-move-task --source-arn <BackupDlq ARN> --destination-arn <BackupQueue ARN>
```

Backups lag at peak on purpose (`BackupMaxConcurrency`). Originals are already safe, and the queue keeps the backlog for 14 days.

To restore from a backup, copy from the backup bucket's `buckets/<id>/backup/<photoId>/`. The table can be restored to any second in the last 35 days (point-in-time recovery).

## Uploader names

Each bucket has `showUploaderNames` (default on), set by an admin at creation or later with `PATCH`. Guests may give a display name when joining or with an upload; it is stored per contributor (`CONTRIB#` items, removed with the bucket) and copied onto each photo. When the flag is off, customers' photo lists carry neither names nor contributor ids, and they cannot filter by contributor. Admins and the guest who took a photo always see the name.

## Album code

An owner listed on the bucket can put a 4-digit code on the album. Platform admins never can: they get 403 `OWNER_ONLY` on all four lock routes, even when listed as owners, and keep every route that shows no photos. While a code is set, owners and admins get 423 `ALBUM_LOCKED` on every route under `/b/<id>/photos` and `/b/<id>/deleted` (lists, image and thumbnail URLs, owner deletes, deleted photos, single restore). The way past it is `x-album-unlock` with a token from `POST /b/<id>/lock/unlock {code}`. The token lasts 60 minutes and is bound to the bucket, the account, the code's version and its salt, so changing or removing the code ends every token. Guests are never asked. Bucket view, details, pause, sizes, owners, backup counts, redrive and bucket deletion stay open. The view adds only `locked`, `canUnlock` (keypad, otherwise "Locked by owner"), `lockedOutUntil` and, for owners who are not admins, `resetNotice` (see Forgotten code).

```text
POST /b/<id>/lock                  {code}             set; needs an email in the ID token (reset links go there)
POST /b/<id>/lock/change           {code, newCode}
POST /b/<id>/lock/remove           {code}
POST /b/<id>/lock/unlock           {code}             -> { unlockToken, expiresAt }
POST /b/<id>/deleted/restore-all   {cursor?}          admins; works while locked; -> { restored, skipped, nextCursor }
```

**Who may use the code.** When the code is set, the bucket's owners at that moment, admins left out, are written to `lock.owners`. Only they may unlock, change or remove it, and only while they are still listed owners. That is also what `canUnlock` says. An owner added later gets 403 `OWNER_ONLY` with no try spent, and the addition is recorded in `lock.events`. Removing an owner takes them off `lock.owners` in the same write, and adding them back does not restore it: their old unlock tokens stop working at once, and the code stays unusable for them until it is reset by the emailed link (W2), which rebuilds the list from the current owners. Tell admins that re-linking a customer has this effect. META's `ownersRev` goes up with every owner add or remove, and setting the code is conditional on it, so the list is exact even when both happen in the same millisecond. A lock written before `lock.owners` existed counts as its setter only.

**Tries.** Only a salted scrypt hash is stored, on META. Each try is spent before the code is checked, in one transaction conditioned on what was just read and on the caller still holding this version of the code, so parallel guesses never get more checks than the limits. Three limits apply:
- per account and bucket (`LOCKTRY#<uid>`, removed with the bucket): five wrong codes lock that account out of the bucket for 15 minutes, doubling each time up to a day;
- per account across all buckets (`UID#<uid> / LOCKBUDGET`, TTL'd): 20 wrong codes in any 24 hours lock the account out everywhere;
- per bucket (`LOCKCEILING`, removed with the bucket): 10 wrong codes in any 24 hours from all accounts together except the one that set the code. When it is full, every other account is locked out of that bucket until the oldest entry is a day old. The setter is never limited by it, and its tries never go into it.

A refusal answers 429 `ALBUM_LOCKED_OUT` with `retryAfter` and `lockedOutUntil`, without checking the code. If the refusal only exists because of tries started in the last 10 seconds (they may still turn out right and be given back), the answer is 503 `BUSY` with `retry-after: 1` instead, so parallel right codes are never told to wait a day. A right code clears only the caller's own counter and gives back only its own entry in the budget and the ceiling. If that give-back keeps losing to other writers, the entry stays counted (the safe direction) and an `albumLockRefundGaveUp` warning is logged with the bucket id and which counter, never the account, the entry or the code. `lockedOutUntil` in the view and `triesLeft` on 403 `WRONG_CODE` take all three limits into account, so other accounts' wrong codes can show up there for a co-owner, without saying whose they were. Lockouts and late owner additions are kept in `lock.events` (the last 20, appended under a sequence condition) for a notice to the owner. They are never returned by the API.

**Restore-all** brings back every deleted photo that can come back, 50 records and about 20 seconds a call: pass `nextCursor` back until it is null. It follows the single restore's rules (quota, `BACKUP_NOT_READY`), skips what cannot come back, so a repeat restores nothing twice, and answers with counts only. On a frozen bucket it is refused with 503 `BUCKET_FROZEN` before any backup is copied. Its cursor and redrive's are sealed (AES-GCM with a key derived from the secret), so they show no photo ids or times.

**Email addresses (known risk, accepted for now).** The album code gives no protection against whoever controls an owner's email address. `index.mjs` takes the email claim from the Firebase ID token whether or not `email_verified` is true, and the setter's address at set time is stored as `lock.email`, where the code reset link (W2) goes. The self-service password reset on the sign-in pages (`password-reset.js`, `requestPasswordReset`) emails that same address. So whoever holds it, for example because an admin typed it wrong or chose it for the customer, can reset the account's password, sign in as that owner (usually the setter, since `lock.email` is the setter's) and, once W2 exists, reset the album code too. This is an account takeover risk, not only a recovery risk. Requiring `email_verified` would not close it, because whoever holds the address can verify it, and it would block owners who are not verified: customer accounts are created by admins with an initial password (`createUserWithEmailAndPassword` in `firebase-config.js`), stay unverified unless the customer verifies, and UID grants work without verification, so setting a code would answer 400 `NO_EMAIL` for most of them. So it is not enforced. The real control is that the owner's email address is correct and theirs: admins must check it when they create or link a customer.

The code only guards the API. S3 backups and DynamoDB point-in-time recovery are never affected by it, and anyone with access to the table or the buckets in AWS is not stopped by it.

**Rollback:** the code before the album lock ignores `lock` on META, so rolling the API back to it silently opens every locked album to owners and admins, with no notice. Prefer a hotfix that keeps the 423 gate. If a full rollback cannot be avoided, list the locked buckets first (META items with a `lock` attribute) and tell their owners. Rolling forward again restores the protection with the same codes. Rolling back to the fix round 1 code (ff24cb8) ignores `lock.owners`, `events`, the ceiling and `ownersRev`; owner adds and removes made while it runs do not bump `ownersRev` or update `lock.owners`, so after rolling forward again, remove and re-add any owner who was removed during that time. The same holds for the fix round 2 code (5486e7e): it does not bump `ownersRev` either, so an owner change it makes can slip past a set made by newer code. This only matters if 5486e7e (or ff24cb8) was ever deployed; as of round 4 neither has been.

### Forgotten code (reset by email link)

Off unless the function has `FORGOT_CODE_ENABLED=true`, `RESET_LINK_BASE` (a plain https page, no query or fragment, for example `https://events.qdsystems.ae/photo-bucket-reset.html`), `SES_REGION` (default `eu-north-1`), `MAIL_FROM` (default `QD Events <no-reply@qdsystems.ae>`) and `ses:SendEmail` on that identity. In `template.yaml` these are the parameters `ForgotCodeEnabled` (default `false`), `ResetLinkBase` (default `https://events.qdsystems.ae/photo-bucket-reset.html`), `SesRegion`, `MailFrom` and `MailDomain`, and the function gets `ses:SendEmail` on `arn:aws:ses:<SesRegion>:<account>:identity/<MailDomain>` only. `deploy.sh` always passes `ForgotCodeEnabled` from the `FORGOT_CODE_ENABLED` environment variable (default `false`), so run `FORGOT_CODE_ENABLED=true ./deploy.sh ...` to keep it on; any deploy without it turns the feature off. A missing or malformed flag, link base or mailer keeps it off and logs `forgotCodeDisabled` once at start. While off, the three reset routes answer 503 `RESET_DISABLED` and no alert email is sent. A missing `ses:SendEmail` permission, SES still in the sandbox or an unverified identity does **not** keep it off: the routes stay on, every send fails and answers like a sent one, and each failure logs `albumLockMailFailed`, which raises `AlbumLockMailFailedAlarm` on the alarm topic (the API function logs to the stack's `ApiFunctionLogs` group, kept 90 days).

```text
POST /b/<id>/lock/reset-request   {}                              -> 202 { sentTo, expiresInMinutes }
POST /b/<id>/lock/reset-preview   {token}                         -> 200 { expiresAt, ownersVersion, owners: [{ you, setCode, hadCode, email }] }
POST /b/<id>/lock/reset           {token, newCode, ownersVersion} -> 200 { locked, unlockToken, expiresAt }
POST /b/<id>/lock/notice/ack      {at}                            -> 200 { resetNotice }
```

- **Who:** listed owners who are not admins. Admins get 403 `OWNER_ONLY` on all four, even listed and even with a valid link, so a link never opens photos for them. Anyone else gets the usual 403 `NOT_AN_OWNER` before anything about the lock is read.
- **Request:** mails a link to `lock.email` (the address of whoever last set the code), never the caller's. The link is `${RESET_LINK_BASE}?bucket=<id>#token=<token>`, built only from configuration, never from the Host header. The token is 32 random bytes; only `sha256("album-reset-v1:<bucket>:<token>")` is stored in `lock.reset`, with the code's version and an expiry 30 minutes out. A newer request replaces the older link. At most 3 sends an hour per bucket (conditional on the stored record, so parallel requests cannot pass it); the 4th is 429 `RESET_RATE_LIMITED` with `retryAfter`. With no code the answer is the same 202 with `sentTo: null`. There is no time padding: only listed owners get this far, and they already see `locked`. If SES fails the answer is still the same 202, the new link is removed and the link it replaced is put back if it was still valid (the send stays counted; a newer link mailed meanwhile is never touched), and `{ albumLockMailFailed, kind: "reset", bucketId, error }` is logged, with no address or token.
- **Preview** checks the link without using it and lists who will hold the new code: the bucket's owners now, admins left out. Only the caller's and the setter's addresses are known to the backend; they are masked (`c***@gmail.com`). Others show only `setCode` and `hadCode` (false means they were added or re-linked after the code was set and get the code through this reset). No account ids.
- **Reset** sets the new code in one conditional write: new hash, version + 1 (every unlock token dies), `lock.owners` rebuilt from the current owners, the caller as setter (`lock.email` becomes their address), the link used up, a `reset-by-email` event, `resetNotice`, and every try counter of the bucket for the new holders deleted (each rebuilt owner's `LOCKTRY` and `LOCKCEILING`, at most 22 items with 20 owners; old guesses say nothing about the new code, and the old setter may no longer be exempt from the ceiling). Daily budgets across buckets stay. It is conditional on the version and the link that were checked, on `ownersRev` and on the event sequence, so of two resets racing with one link exactly one wins. `ownersVersion` must be the one the preview showed, otherwise 409 `OWNERS_CHANGED` and the link is kept for a fresh preview. Errors: 400 `INVALID_CODE`, `INVALID_REQUEST`, `NO_EMAIL`, `RESET_LINK_INVALID` (unknown, used, expired, other bucket, code changed or removed since), 403 `OWNER_ONLY`/`NOT_AN_OWNER`, 409 `OWNERS_CHANGED`.
- **Notice:** META `resetNotice: { at, by: "email" | "support", seen: { <uid>: ms } }`. The view gives listed non-admin owners `resetNotice: { at, by }` or `null`, for 30 days, until that account acknowledges it with the same `at` (an older `at` never hides a newer notice). The resetter is marked seen. Admin views do not carry it.
- **Alerts:** a lockout (5 wrong codes) and an owner added after the code was set each mail `lock.email`, at most once per kind per bucket per hour (`LOCKALERT#<kind>`). The lockout mail says how many lockouts the last day had (from `lock.events`). No code, account id, address or link is in them, and a failed alert never changes the answer.
- Mail goes through `src/mail.mjs`: SES v2 SendEmail over a SigV4 signed fetch (`@smithy/signature-v4`, already a dependency). Bodies are plain bilingual sentences with no event name: names are typed by owners and admins, and a security mail must not carry text someone else chose (bidi characters, look-alike links). The link is escaped in HTML.

**Known limits.** Only `lock.email` gets the link: if that owner was removed from the bucket, the email still goes to them, and the remaining owners need the support reset. The preview cannot name other owners (the backend never sees their addresses). The reset gives the code to every current owner, including one an admin added; the preview is where the resetter sees that.

### Support reset (break glass)

For an owner who cannot use the email link (address lost, setter gone). There is no app route. Run it from Terminal on your Mac, which already has the AWS CLI login (`aws configure`, default profile, region eu-north-1). If `aws sts get-caller-identity` fails, sign in again first.

1. Check who is asking, out of band, against the event's owner records.
2. Find the bucket id: in the admin dashboard open the event's **Manage photos**. The id is the part after `?bucket=` in the address bar.
3. Dry run (changes nothing):

   ```bash
   cd ~/Desktop/QD-event-system/backend && npm run support-reset -- <bucketId>
   ```

   It prints the table, bucket, event name, owner count, when the code was set and the masked reset address. Never a hash, a link or a full address. Check it is the right event.
4. Apply, the same command with `--confirm`:

   ```bash
   cd ~/Desktop/QD-event-system/backend && npm run support-reset -- <bucketId> --confirm
   ```

   In one transaction conditional on the version it read, it removes `lock`, sets `resetNotice { by: "support" }` and writes `LOCKAUDIT#<time>`; then it deletes this bucket's `LOCKTRY#*` and `LOCKCEILING`. If the code changed in between it changes nothing and exits 1: run the dry run again. If it says the counters were not cleared, run the same `--confirm` command again.
5. Tell the owner to set a new code in the app. That set takes the bucket's owners at that moment (admins left out), which is how the owners list is rebuilt.

The npm script defaults to region `eu-north-1` and stage `shared` (table `pbs-shared`). Override with `AWS_REGION=... PBS_STAGE=... npm run support-reset -- <bucketId>`, and pick another AWS profile with `AWS_PROFILE=...`. If `node_modules` was last installed by `deploy.sh` (Linux build), run `npm ci` in `backend/` first.

Exit codes: 0 done or nothing to do, 1 refused, 2 bad arguments.

## Event songs

Admins upload one MP3 per invitation event, at most 15 MB and signed for `audio/mpeg`. The upload goes to `audio/__uploads__/<eventId>/<uploadId>.mp3`, where a one-day lifecycle rule removes abandoned uploads. Commit validates two consecutive MPEG Layer III frames on a separate playback copy. The `EVENT#<eventId> / SONG` record switches to that copy only if the song revision still matches the revision when the upload was granted. Replacement and deletion permanently remove the previous playback key and its versions without touching concurrent uploads. The API role may delete versions under `audio/*` only. Anyone with the event id can get a 15-minute signed URL, cacheable for 5 minutes. Songs are not counted in bucket sizes or backed up.

## Monitoring

Every alarm notifies the required `AlarmTopicArn`. Thresholds are provisional until the load test.

| Alarm | Fires on |
| --- | --- |
| `BackupDlqAlarm` | A photo failed backup 5 times |
| `Api5xxAlarm` | More than 50 5xx in 5 minutes. Includes 503 `BUSY` and frozen buckets |
| `Api429Alarm` | More than 100 429s in 5 minutes, counted from the access log, since HTTP APIs have no throttle metric. Includes mint limits |
| `ApiFunctionThrottleAlarm` | Any Lambda concurrency throttle on the API function |
| `PhotoPurgeVolumeAlarm` | More than `PhotoPurgeAlarmThreshold` (1000) permanent deletes in 5 minutes |

Access logs go to the `ApiAccessLogs` log group for 30 days. They hold source address and path, never query strings or headers.

## Capacity

Each bucket has 32 counter shards (4 for demos). A commit is one transaction: the photo record plus one randomly chosen shard, which pays under the condition `free >= bytes`. `limit = sum(free) + sum(bytes)` always holds, so **the committed total cannot exceed the limit, by any amount**, however many writers race. Not counted against the limit: uploads not yet committed, hidden originals during their 30 days, backups (including those kept for deleted photos), and the copies of a commit refused in its last instant. Those are removed by the admin sweep 5 to 10 minutes later, unless a parallel retry of the same upload committed them by then.

Conflicts are retried with full jitter on another shard. If retries run out, or S3 answers `SlowDown` (a new bucket does under a sudden burst until it scales), the API answers 503 `BUSY` with `Retry-After`, never 500, and the client's retry is safe because commit is idempotent.

Guest token minting allows 1200 a minute per bucket and 1000 a minute per source address (a whole venue can share one address; the load test showed 300 turned away part of a 500-guest room that joined within one minute), plus a route throttle of 200 a second across all buckets.

## Tests

```bash
npm test                                   # everything
npm run test:concurrency                   # 200 devices against the real handler and store
DEVICES=2000 npm run test:concurrency      # 10x
```

The tests run the real `store.mjs` over `test/helpers.mjs`, an in-memory table that parses and evaluates expressions, holds item locks during transactions and injects `TransactionConflict`s. It proves the logic, not AWS latency or limits. Measuring those needs a disposable stack.
