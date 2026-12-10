# Tracka production backup — R2 setup

This branch contains **preflight scaffolding only**. It does not connect to production, export data, encrypt files, or upload objects.

## Target
- R2 bucket: `tracka-prod-backups`
- Account: connected Cloudflare account
- Bucket is private: the managed `r2.dev` endpoint is disabled and no custom domain is attached.

## Required GitHub Actions secrets
Add these only after creating and validating the dedicated R2 S3 credentials:
- `SUPABASE_DB_URL`: production Postgres connection string (read-only database role preferred where feasible).
- `SUPABASE_SERVICE_ROLE_KEY`: only if the Storage export implementation requires it; never expose it to logs or client code.
- `R2_ACCOUNT_ID`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `BACKUP_ENCRYPTION_KEY`: high-entropy encryption key stored separately from backup objects.

Never commit secret values or print them in workflow logs.

## Important limitation
The Cloudflare account connection used for API management cannot reveal or create the long-lived S3 secret access key through the available R2 bucket-management endpoints. R2 S3 credentials must be created from the Cloudflare dashboard (R2 API Tokens / S3 API credentials). Do not substitute a general Cloudflare API token.

Create a dedicated credential limited to the `tracka-prod-backups` bucket and object read/write only. Do not grant bucket administration or account-wide permissions. Keep the secret value securely; it is shown only at creation.

## Backup implementation gate
Do not implement the production export until all of the following are designed and tested:
1. A consistent PostgreSQL backup approach, including required Supabase-managed schemas and Auth data.
2. A separate Storage object export (database metadata alone is not the object contents).
3. Encryption before upload; encryption key recovery procedure stored separately.
4. Checksums, manifest, timestamp, retention and immutable/offline second copy considerations.
5. Restore drill into a separate test project, validating users, relational integrity, Storage objects and row-count baselines.

The current workflow `.github/workflows/r2-backup-preflight.yml` is manual-only and checks secret presence without revealing values. It deliberately performs no backup operation.
