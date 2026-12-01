# Deploy Voxora to Google Cloud and Vercel

This guide deploys the FastAPI API to Cloud Run, the Next.js client to Vercel,
and keeps the old Cloud Run web URL as a redirect to Vercel. Use it for an
invite-only beta with one API instance. The current application is not ready
for unrestricted production use.

Status checked on 2026-10-30:

- The API has IP, device, session, concurrency, turn, and provider-usage limits.
- The rate limiter is process-local. A restart clears it, and multiple instances
  would each enforce separate quotas.
- Browser fingerprint fields and the first `X-Forwarded-For` address can be
  spoofed.
- The unauthenticated `DELETE /api/v1/voice/metrics` endpoint can reset
  process-local metrics.
- At `LOG_LEVEL=INFO`, the API logs transcript text. The deployment below uses
  `LOG_LEVEL=WARNING` as a temporary privacy measure.
- The frontend lint gate currently fails. The API tests pass.

Read [Production blockers](#production-blockers) before opening the service to
the public.

## Prerequisites

You need:

- A Google Cloud project with billing enabled.
- A Vercel account and a project connected to this repository.
- The Owner role, or equivalent permissions to create service accounts, grant
  IAM roles, and deploy Cloud Run services.
- The `gcloud` CLI.
- A Sarvam API key.
- An API key for an OpenAI-compatible LLM endpoint.
- The repository at a commit you intend to deploy. Commit local changes before
  building so the deployed revision has a traceable source revision.

Run the commands from the repository root. Cloud Shell is the simplest
environment.

## 1. Configure the Google Cloud project

Set the project, region, and image tag. The examples use `asia-south1` for India.
Choose another Cloud Run region if your users and providers are elsewhere.

```bash
export PROJECT_ID="YOUR_PROJECT_ID"
export REGION="asia-south1"
export REPO="voxora"
export TAG="$(date -u +%Y%m%d%H%M%S)"

gcloud auth login
gcloud config set project "$PROJECT_ID"
```

Enable the required APIs:

```bash
gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  iam.googleapis.com
```

Create an Artifact Registry repository:

```bash
gcloud artifacts repositories create "$REPO" \
  --repository-format=docker \
  --location="$REGION" \
  --description="Voxora deployment images"
```

Create dedicated Cloud Run runtime accounts:

```bash
gcloud iam service-accounts create voxora-api-run \
  --display-name="Voxora API runtime"

gcloud iam service-accounts create voxora-web-run \
  --display-name="Voxora web redirect runtime"

export PROJECT_NUMBER="$(
  gcloud projects describe "$PROJECT_ID" --format="value(projectNumber)"
)"
export API_SA="voxora-api-run@${PROJECT_ID}.iam.gserviceaccount.com"
export WEB_SA="voxora-web-run@${PROJECT_ID}.iam.gserviceaccount.com"
export CB_SA="${PROJECT_NUMBER}@cloudbuild.gserviceaccount.com"
```

Allow Cloud Build to push images to Artifact Registry:

```bash
gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${CB_SA}" \
  --role="roles/artifactregistry.writer" \
  --quiet
```

The Cloud Run service agent can normally pull images from Artifact Registry
without another manual binding. If a deployment fails to pull the image, verify
the service agent's Artifact Registry access.

## 2. Store provider credentials in Secret Manager

The API reads provider credentials at runtime. The credentials are not included
in either container image.

Create the secrets:

```bash
read -rsp "Sarvam API key: " SARVAM_KEY
echo
printf '%s' "$SARVAM_KEY" | gcloud secrets create voxora-sarvam-api-key \
  --replication-policy=automatic \
  --data-file=-
unset SARVAM_KEY

read -rsp "LLM API key: " LLM_KEY
echo
printf '%s' "$LLM_KEY" | gcloud secrets create voxora-llm-api-key \
  --replication-policy=automatic \
  --data-file=-
unset LLM_KEY

openssl rand -hex 48 | gcloud secrets create voxora-rate-limit-secret \
  --replication-policy=automatic \
  --data-file=-
```

Grant the API runtime account access to those three secrets:

```bash
for SECRET in \
  voxora-sarvam-api-key \
  voxora-llm-api-key \
  voxora-rate-limit-secret
do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:${API_SA}" \
    --role="roles/secretmanager.secretAccessor" \
    --quiet
done
```

Configure provider-side spending limits and a Google Cloud budget alert. The
application quotas reduce abuse risk, but they do not guarantee a maximum
provider bill.

## 3. Build and deploy the API

Set the image path and build the API:

```bash
export API_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/api:${TAG}"

gcloud builds submit api \
  --tag "$API_IMAGE" \
  --timeout=30m
```

Create a runtime environment file:

```bash
cat >/tmp/voxora-api.env.yaml <<'YAML'
APP_NAME: Voxora
VERSION: 0.1.0
CORS_ORIGINS: https://placeholder.invalid
LOG_LEVEL: WARNING

LLM_PROVIDER: auto
LLM_BASE_URL: https://api.openai.com/v1
LLM_MODEL: gpt-4o-mini

RATE_LIMIT_ENABLED: "true"
REQUIRE_BROWSER_CLIENT: "true"
TRUST_PROXY_HEADERS: "true"
ALLOWED_UNLIMITED: ""
RATE_LIMIT_MAX_SESSION_SECONDS: "900"
PLATFORM_MAX_TURNS: "10"
RATE_LIMIT_PLATFORM_TURNS_HOUR: "10"
RATE_LIMIT_PLATFORM_TURNS_DAY: "240"
YAML
```

Change `LLM_BASE_URL` and `LLM_MODEL` to match your provider. `LOG_LEVEL=WARNING`
suppresses the current transcript logging at INFO level.

Deploy the API:

```bash
gcloud run deploy voxora-api \
  --image "$API_IMAGE" \
  --region "$REGION" \
  --platform managed \
  --service-account "$API_SA" \
  --port 8000 \
  --allow-unauthenticated \
  --cpu 1 \
  --memory 1Gi \
  --concurrency 20 \
  --min-instances 1 \
  --max-instances 1 \
  --timeout 1200 \
  --env-vars-file /tmp/voxora-api.env.yaml \
  --set-secrets "SARVAM_API_KEY=voxora-sarvam-api-key:latest,LLM_API_KEY=voxora-llm-api-key:latest,RATE_LIMIT_SECRET=voxora-rate-limit-secret:latest"
```

Keep both the minimum and maximum instance count at one. The in-memory limiter
does not share counters between instances. A minimum of one instance keeps the
counters alive between bursts, but it incurs idle-instance cost. Cloud Run still
restarts instances and creates new revisions, so these limits are not durable
quotas.

The 1,200-second Cloud Run timeout exceeds the API's 900-second session limit.
The API closes a voice session before Cloud Run terminates the WebSocket.

`TRUST_PROXY_HEADERS=true` is a beta setting. The current code trusts the first
`X-Forwarded-For` address, which a client can forge. Leaving this setting false
behind Cloud Run can instead group legitimate clients under a proxy address.

Get the API URL:

```bash
export API_URL="$(
  gcloud run services describe voxora-api \
    --region "$REGION" \
    --format="value(status.url)"
)"

curl -fsS "$API_URL/healthz"
```

The expected health response is:

```json
{"status":"ok"}
```

The current health endpoint checks only process health. It does not verify the
Sarvam key, LLM key, or provider connectivity. Run a real voice session during
verification.

## 4. Deploy the web client to Vercel

Import this repository into Vercel and set the project root directory to
`web`. Vercel detects Next.js and runs the package's `build` script, which also
copies the local VAD assets into `public/vad`.

`NEXT_PUBLIC_API_URL` is embedded in the browser bundle at build time. Add it to
the Vercel project for Production, Preview, and Development as needed:

```text
NEXT_PUBLIC_API_URL=https://voxora-api-...run.app
```

Use the `$API_URL` from the previous step. Redeploy after changing the API URL.

Once the deployment is ready, record its stable production origin:

```bash
export VERCEL_WEB_URL="https://voxora-web-next.vercel.app"
```

The Cloud Run web service no longer serves Next.js. Replace it with the
lightweight redirect in `web/redirect` so existing Cloud Run links continue to
resolve:

```bash
export WEB_REDIRECT_IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/${REPO}/web-redirect:${TAG}"

gcloud builds submit web/redirect \
  --tag "$WEB_REDIRECT_IMAGE" \
  --timeout=10m

gcloud run deploy voxora-web \
  --image "$WEB_REDIRECT_IMAGE" \
  --region "$REGION" \
  --platform managed \
  --service-account "$WEB_SA" \
  --port 8080 \
  --allow-unauthenticated \
  --cpu 0.1 \
  --memory 128Mi \
  --concurrency 1000 \
  --min-instances 0 \
  --max-instances 10 \
  --timeout 60 \
  --set-env-vars "VERCEL_WEB_URL=${VERCEL_WEB_URL}"
```

The Nginx template substitutes `VERCEL_WEB_URL` when the container starts and
preserves the requested path and query string in the redirect.

Get the old Cloud Run URL:

```bash
export REDIRECT_URL="$(
  gcloud run services describe voxora-web \
    --region "$REGION" \
    --format="value(status.url)"
)"
```

## 5. Allow the Vercel origin in the API

The API rejects WebSocket sessions from origins that are not listed in
`CORS_ORIGINS`.

```bash
gcloud run services update voxora-api \
  --region "$REGION" \
  --update-env-vars "CORS_ORIGINS=$VERCEL_WEB_URL"
```

This update creates a new API revision and resets the process-local rate-limit
state once. Complete the update before giving users the web URL.

If you later add a custom domain, add its exact browser origin. Separate
multiple origins with commas:

```text
https://voxora.example.com,https://voxora-web-next.vercel.app
```

Do not include a path or trailing slash in an origin.

## 6. Verify the deployment

Check the public endpoints:

```bash
curl -fsS "$API_URL/healthz"
curl -fsS "$API_URL/api/v1/voice/voices" >/dev/null
curl -fsS "$VERCEL_WEB_URL/app" >/dev/null
curl -sSI "$REDIRECT_URL/app" | grep -i '^location:'

printf 'Open this URL: %s/app\n' "$VERCEL_WEB_URL"
printf 'API URL: %s\n' "$API_URL"
```

The redirect response should point to `${VERCEL_WEB_URL}/app`.

Open the printed web URL in a browser. Start a voice session, allow microphone
access, speak, wait for a response, and interrupt the response by speaking
again.

Check recent API logs:

```bash
gcloud logging read \
  'resource.type="cloud_run_revision" AND resource.labels.service_name="voxora-api"' \
  --freshness=15m \
  --limit=50
```

Check the deployed scaling settings:

```bash
gcloud run services describe voxora-api \
  --region "$REGION" \
  --format="yaml(spec.template.metadata.annotations,spec.template.spec)"
```

Confirm that the API has one minimum and one maximum instance.

## Redeploy

Before a redeploy:

1. Commit the source change.
2. Run the API tests and the frontend checks.
3. Create a new image tag.
4. Repeat the API deployment.
5. Redeploy Vercel if `API_URL` or other `NEXT_PUBLIC_*` values changed.
6. Recheck CORS and run a browser voice session.

Set a new tag for each build:

```bash
export TAG="$(date -u +%Y%m%d%H%M%S)"
```

Do not reuse image tags for different source revisions.

## Production blockers

Treat the following items as required work before an unrestricted production
launch.

1. Move rate-limit counters to a shared atomic store such as Memorystore for
   Redis or Firestore. Add TTLs and remove stale local bucket entries.
2. Issue a server-signed session identity at a protected bootstrap endpoint, or
   require a CAPTCHA token. Do not rely on client-supplied browser fingerprints
   as an identity.
3. Resolve the proxy IP handling. Use a trusted load balancer or API gateway,
   validate forwarded addresses at the correct hop, and keep a server-derived
   IP quota as a second layer.
4. Protect or remove `GET /api/v1/voice/metrics` and
   `DELETE /api/v1/voice/metrics`.
5. Remove transcript text from application logs, or update the privacy policy
   and define a retention period.
6. Fix the Biome errors and require tests, type checking, linting, and the
   production build in CI before deployment.
7. Load-test the real Cloud Run WebSocket path with the intended concurrency,
   session duration, disconnect behavior, and provider latency.
8. Put a custom domain behind an external Application Load Balancer and add
   Cloud Armor rate rules if the service is public. Cloud Armor per-IP rules
   protect the handshake and transport. The API still needs shared turn and
   provider-usage quotas.
9. Add alerts for Cloud Run error rate, instance saturation, WebSocket
   disconnects, provider failures, and billing anomalies.

Running one API instance is a stopgap for the current code. It does not provide
high availability and it does not turn the in-memory quotas into durable,
strict limits.

## Troubleshooting

If the browser requests `http://localhost:8000`, the Vercel deployment was built
without the production API URL. Set `NEXT_PUBLIC_API_URL` in the Vercel project
and redeploy.

If the WebSocket closes with `Origin not allowed`, set `CORS_ORIGINS` to the
exact `VERCEL_WEB_URL`, then retry from a new browser session.

If all users appear to share an IP limit, inspect the API's client address
handling. The current proxy-header behavior is suitable only for a controlled
beta.

If Cloud Build cannot push the image, verify that the Cloud Build service
account has `roles/artifactregistry.writer` on the project.

If Vercel cannot fetch the Geist fonts used by `next/font`, check the project's
build logs and network policy.

If Cloud Run marks the service healthy but voice sessions fail, check Secret
Manager access, `LLM_BASE_URL`, `LLM_MODEL`, and provider-side key status. The
`/healthz` endpoint does not test those dependencies.
