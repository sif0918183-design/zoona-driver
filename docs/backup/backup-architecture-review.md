# Tracka production backup — architecture review (design only)

Status: **DESIGN / NOT APPROVED FOR PRODUCTION EXPORT**

This document records the verified backup boundaries and the work still required. It does not contain production data or credentials. No export, encryption, upload, schedule, or restore has been run.

## 1. Source environment verified

- Supabase production project: Tracka production.
- PostgreSQL engine: 17; reported server version at inspection: 17.6.
- The inspection used read-only metadata/count queries only.
- The production database contains application tables plus Supabase-managed Auth and Storage schemas.
- Storage currently has at least one bucket and object according to a read-only metadata check. This is a point-in-time observation, not a fixed inventory.

## 2. PostgreSQL backup boundary

Supabase's current CLI reference states that `supabase db dump` runs pg_dump with Supabase-specific filtering and excludes managed schemas, including `auth` and `storage`. It also states that the default dump omits data and custom roles unless the relevant flags are supplied.

Therefore, **a normal `supabase db dump` is not a complete Tracka backup**. The implementation must explicitly account for:
- Application schema and application data.
- Custom database roles and grants/default privileges, with passwords and platform-managed roles treated carefully.
- PostgreSQL extensions and their versions/configuration.
- Auth data, separately from the normal CLI dump.
- Storage bucket configuration and object metadata, separately from the normal CLI dump.

The official restore guide describes a dump containing `auth.users`, while the current CLI reference explicitly says the CLI excludes the `auth` schema. Because these official pages are not fully consistent, this project will not assume Auth coverage. The exact Auth export/restore method must be proven against an isolated test project before production use.

## 3. Auth coverage — unresolved gate

A complete recovery design must decide and test which Auth records are required:
- User accounts and password hashes.
- Identity/provider links.
- MFA configuration and recovery data, if enabled.
- Sessions and refresh tokens (normally do not blindly restore live sessions; document re-authentication/revocation behavior).
- Auth configuration outside the database: providers, redirect URLs, SMTP, URL settings, JWT/signing configuration and secrets.

The service-role API key alone is not proof that password hashes and all Auth internals can be exported. Do not use an Auth Admin list-users API export as a substitute for a full Auth backup unless the restore test proves that credentials and required identity data are preserved.

## 4. Storage coverage

Database metadata is not the stored file bytes. The implementation must separately:
1. Inventory every bucket and its configuration.
2. Enumerate all object paths with pagination and recursive folder handling.
3. Download each object as binary without altering its bytes.
4. Preserve relevant metadata (content type, cache control and supported custom metadata).
5. Record object size and SHA-256 checksum.
6. Verify the downloaded bytes against the checksum before encryption/upload.

The Storage export method must handle large files, retries, rate limits, pagination, duplicate names, and partial failures. A backup must fail closed if any object is omitted or cannot be verified.

The Supabase service-role key is highly privileged and bypasses normal Storage RLS protections. If the Storage API requires it, keep it only as a GitHub Actions secret, expose it only to the narrow export step, never print it, and consider rotating it after the first controlled validation. Do not expose it to client code.

## 5. Consistency and point-in-time correctness

The database, Auth records, Storage metadata and object bytes can change while a backup runs. A set of independent exports may not represent one consistent point in time.

Before production use, choose and test a strategy that:
- Captures a consistent PostgreSQL snapshot (including any separately exported tables) or clearly documents the achievable recovery-point gap.
- Records backup start/end timestamps in UTC.
- Captures object inventory before and after transfer, and detects additions/deletions during the run.
- Uses a final manifest and refuses to label a backup successful when counts, sizes, or checksums differ.
- Does not pause, lock, or change production application behavior without separate approval.

A first implementation should be manual-only. No scheduled backups until a full restore drill succeeds.

## 6. Encryption and R2 layout

- Encrypt every database dump, Auth export, Storage object archive and sensitive manifest before upload.
- Use authenticated encryption and document key recovery. The decryption key must be held separately from R2 and separately recoverable from GitHub.
- Never upload plaintext dumps or raw object files.
- Upload to the private `tracka-prod-backups` bucket using a dedicated R2 S3 credential limited to that bucket.
- Use unique timestamped backup prefixes; do not overwrite the last known-good backup.
- Upload a final manifest containing file names, byte sizes, SHA-256 hashes, source project identifier, backup timestamps, tool versions and completion status.
- Verify uploaded object sizes/checksums by reading them back from R2 before marking the run successful.
- Retention/deletion policies remain disabled until restore and retention requirements are approved.

## 7. Restore drill requirements

Restore only into a separate isolated Supabase test project — never over production during a drill.

The drill must validate:
- Tables, views, functions, triggers, extensions, RLS policies, grants and database relationships.
- Auth user count and ability to authenticate test accounts (without exposing or logging password hashes).
- Storage bucket configuration, object counts, byte sizes and SHA-256 checksums.
- Key Tracka workflows and row-count baselines for customers, drivers, rides, travel requests, balances and limousine contracts.
- A written list of platform settings that require manual recreation (Auth providers, secrets, edge functions, cron jobs, Realtime publication, webhooks, custom domains and API keys).

A backup is not considered recoverable until this drill passes.

## 8. Workflow stages (proposed)

1. **Preflight** — check secret presence, tool versions, connectivity and R2 bucket access; no data export.
2. **Inventory** — read-only inventory of schemas, extensions, Auth coverage, buckets and objects; no file contents exported.
3. **Dry-run** — test export and restore using a non-production Supabase project.
4. **Production snapshot** — manual run only, after explicit approval; export, encrypt, checksum, upload and read-back verification.
5. **Restore drill** — isolated test project only.
6. **Schedule** — only after approval of retention, cost, key recovery and successful restore drill.

The current workflow is only stage 1's secret-presence check. It does not yet test connectivity or R2 permissions.

## 9. Outstanding decisions before implementation

- Prove a supported, complete Auth export and restore method for the current Supabase-managed Auth version.
- Select one consistent-snapshot approach for PostgreSQL and separately exported Auth/Storage metadata.
- Select the encryption implementation and verify key recovery from an offline copy.
- Confirm GitHub Actions runner limits and a safe approach for large Storage objects (streaming/chunking; no plaintext artifacts).
- Confirm R2 multipart upload, retry, checksum/read-back behavior and lifecycle/retention policy.
- Add a non-production test credential and perform the first dry-run without production secrets.

## References

- Supabase Database Backups: https://supabase.com/docs/guides/platform/backups
- Supabase CLI `db dump`: https://supabase.com/docs/reference/cli/supabase-db-dump
- Supabase Backup and Restore using the CLI: https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore
- Supabase Storage listing/performance: https://supabase.com/docs/guides/storage/production/scaling

## 10. Non-production test-project readiness check (2026-12-11)

A read-only metadata query was run against the separate Supabase test project. It reported:
- PostgreSQL 17.12.
- 47 public base tables.
- 6 installed extensions.
- 0 Auth users.
- 0 Storage buckets and 0 Storage objects.

This confirms that the test project currently provides a database schema surface for controlled checks, but it does **not** provide representative Auth or Storage fixtures for a meaningful recovery drill. In particular:
- Do not copy production users, password hashes, sessions, or private files into the test project as an assumed setup step.
- Prepare explicitly synthetic test Auth accounts and non-sensitive test Storage objects, or use a dedicated isolated fixture project, before validating those restore paths.
- A zero-object Storage result is not evidence that the backup implementation can correctly enumerate, download, encrypt, upload, and restore real objects.
- A zero-user Auth result is not evidence that password credentials, identity links, or Auth configuration can be recovered.

The metadata check did not modify the test project. It did not test a database dump, Auth export, Storage transfer, encryption, R2 access, or restore. No production connection was used.

## 11. Next safe implementation boundary

The next executable workflow should be explicitly test-only and must use a dedicated test database connection secret (for example, `SUPABASE_TEST_DB_URL`). It must not fall back to `SUPABASE_DB_URL`, the production secret. Any test Storage credential must also be separately named and scoped to the test project. Until those test-only credentials and representative fixtures exist, continue with documentation and static review rather than attempting a production export.

## 12. First production-backup workflow attempt — stopped safely

A workflow run was triggered on 2026-12-11. Package installation succeeded, and the secret-presence checks found the configured values. The run then stopped at the encryption-key strength check because `BACKUP_ENCRYPTION_KEY` contains fewer than 32 characters.

Consequently:
- No connection to the production database was opened.
- No PostgreSQL dump was created or exported.
- No encryption was performed.
- No object was uploaded to or deleted from R2.
- The runner cleanup step completed.

Required action before retry: replace the GitHub Actions secret `BACKUP_ENCRYPTION_KEY` with a high-entropy value of at least 32 characters (preferably 32 random bytes or more, represented securely). Do not send the value in chat or commit it. Keep a recoverable offline copy: losing this key makes the encrypted backup unreadable. After the secret is updated, the workflow must be triggered again.
