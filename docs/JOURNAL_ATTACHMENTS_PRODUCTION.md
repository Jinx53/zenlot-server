# Production setup — Journal V3 attachments

This runbook prepares the production API for private journal attachments. It
does **not** authorize a deployment, restart, database migration, or enabling
uploads. Keep all Journal V3 phases together for the release. See
[the attachment contract and release checklist](JOURNAL_ATTACHMENTS.md).

## 1. R2 storage (already provisioned)

| Environment | Bucket | Access |
|---|---|---|
| Production | `zenlot-journal-attachments-production` | Private |
| Staging | `zenlot-journal-attachments-staging` | Private |

The production bucket was created in Standard storage, Eastern North America.
It is empty with public access disabled. In Cloudflare, open **R2 Object
Storage → zenlot-journal-attachments-production → Settings** and verify that
the public development URL and public custom domains are disabled. Do not
use `zenlot-images` or the content-agent bucket for customer attachments.

## 2. Create a production-only R2 service credential

In Cloudflare **R2 Object Storage → Manage API Tokens**:

1. Create an **Account API token** named `zenlot-journal-attachments-production-api`.
2. Select **Object Read & Write**, and restrict access to the **single**
   production attachment bucket above. Do not select all buckets or Admin access.
   The API needs object read, write/copy, delete, and bucket listing.
3. Choose a managed credential lifetime/rotation schedule. Store the resulting
   S3 **Access Key ID** and **Secret Access Key** immediately in the production
   API's approved secrets store. The general Cloudflare API token is not a
   substitute for the S3 credentials.
4. Copy the account-level **S3 API endpoint** from the R2 dashboard. Use the
   HTTPS S3 endpoint, not a public `r2.dev` URL or a bucket-specific URL.

Do not reuse the staging token; do not paste credentials into tickets, chat,
GitHub, terminal history, build artifacts, or mobile configuration. The
credentials belong only in the backend. Client uploads/downloads use
short-lived signed URLs.

## 3. Production backend configuration

Add the following **seven settings** to the environment consumed by the
running production NestJS API. Placeholders below are not actual credentials
and must be replaced securely.

```dotenv
ATTACHMENT_UPLOADS_ENABLED=false
STORAGE_PROVIDER=r2
STORAGE_BUCKET=zenlot-journal-attachments-production
STORAGE_REGION=auto
STORAGE_ENDPOINT=https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com
STORAGE_ACCESS_KEY_ID=<R2_S3_ACCESS_KEY_ID>
STORAGE_SECRET_ACCESS_KEY=<R2_S3_SECRET_ACCESS_KEY>
```

Keep the existing `BACKGROUND_DATABASE_URL` pointing to the **direct production
PostgreSQL connection** (not staging or an Accelerate proxy). It supports bounded
attachment verification and the cleanup worker; do not replace it with a
storage credential. Preserve all existing API settings.

### AWS — determine which deployment owns the live API

Sign into the AWS account/region hosting the live production ALB for
`api.zenlot.net`. Confirm the correct instance(s), service/container, and
current configuration source before making changes. Do not assume a Terraform
environment or secret is live simply because it is present in the infrastructure
repository.

**If the live deployment uses Secrets Manager:** locate the existing production
API secret (the infrastructure design calls it `zenlot/prod/api`, in
`us-east-1`, with regional replicas). In Secrets Manager, retrieve the
**existing** key/value object in the console, edit/add only the seven R2
keys above, and save a new version; retain every unrelated key. Confirm the
instance role can read that existing secret. A missing secret is a reason to
verify the deployment/account, not create a new unused secret. Do not replace
the existing secret with an incomplete dotenv file or print its contents.
The new version is consumed when the service next starts; do **not** roll
instances just to stage credentials.

**If the live deployment still uses an EC2-managed dotenv/service environment:**
use its actual existing production service configuration. In the current
backend, `NODE_ENV=production` or `prod` loads `.env.prod` followed by
`.env`; injected environment variables have precedence. Edit the real
production configuration (not a local or staging copy), preserve unrelated
keys, and ensure secret files are readable only by the service owner
(e.g. mode 0600 with correct ownership). Prefer a secret manager or
protected service environment over a plaintext file. Do not package real
credentials into the application image or deployment archive. If there are
multiple API instances, make the settings available consistently to all of
them before the eventual rollout. No restart is needed to stage configuration.

Do not create new IAM access keys, broaden an IAM role, or modify the ALB,
DNS, or public bucket permissions for this task. No AWS S3 bucket is needed:
Cloudflare R2 is the object store, and AWS hosts the API.

## 4. CORS (only if a web client uploads directly)

Native iOS and Android clients do not require browser CORS. If a production
web attachment client is being released, verify its actual HTTPS origin and
configure that exact origin in **the production R2 bucket's CORS policy**.
Do not allow localhost, staging, wildcard origins, or unrelated sites.
Allow PUT, GET and HEAD; permit the actual request headers (Content-Type
and required x-amz headers); expose ETag if the client needs it. Example
policy shape (replace the placeholder with the verified deployed origin
before applying):

```json
[
  {
    "AllowedOrigins": ["https://<VERIFIED_PRODUCTION_WEB_ORIGIN>"],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["Content-Type", "x-amz-*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

CORS is not authentication. Continue to require signed URLs; do not make the
bucket public. Leave CORS unset if no production web attachment client is
being released.

## 5. Release gates (later, not part of configuration preparation)

- [ ] Confirm the same configuration pattern works in staging with its **own**
  scoped credential; upload, preview, download, delete and Keep note all work.
  Verify wrong MIME/size, expired signatures, and cross-account rejection.
- [ ] Verify older released mobile clients and real-device attachment flows,
  physical push/accessibility, and the combined Journal V3 release checks.
- [ ] Confirm production DB backups and recovery plan; apply the reviewed
  forward-only migrations before enabling new writes. Use the repository's
  production migration workflow (`yarn db:migrate:status:prod` and
  `yarn db:migrate:prod` with the correct production DB configuration).
  Never run `prisma db push` in production.
- [ ] Deploy the approved backend release first with
  `ATTACHMENT_UPLOADS_ENABLED=false`. Verify `GET /health` and normal
  authentication/journal reads, storage configuration, and queue readiness.
  Health alone does not prove attachment access. Verify bucket isolation and
  permissions using a bounded disposable test; do not use a customer's file.
- [ ] Release the compatible iOS/Android native build for the combined journal
  phases (attachments use native picking and preview support). Enable uploads
  only after explicit release approval and validation.
- [ ] Monitor rejected uploads, storage and cleanup errors, deletion-outbox
  backlog, R2 usage and costs. Never log signed URLs or secret values. Rotate
  credentials by creating a replacement restricted to the same bucket,
  installing it, verifying the new release, then revoking the old key.

If an issue occurs, disable **new uploads** with
`ATTACHMENT_UPLOADS_ENABLED=false` and follow the approved configuration
rollout. Preserve existing attachment objects, database rows and deletion
outbox. Do not roll back to a backend that can cascade-delete V3 journal
content after new writes have been enabled. Do not switch storage buckets
without the documented migration/rollback procedure.

References: [R2 S3 authentication](https://developers.cloudflare.com/r2/api/s3/tokens/),
[R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/),
[attachment implementation and storage lifecycle](JOURNAL_ATTACHMENTS.md).
