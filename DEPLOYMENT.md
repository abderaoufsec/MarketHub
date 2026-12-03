# MarketHub — Deployment Guide (free tier)

This guide takes the repository to a working public deployment using free
services:

```
Browser
  │
  ├── Vercel  ───────────────  Next.js frontend
  │      │  HTTPS + cookies (SameSite=None, Secure, HttpOnly)
  │      ▼
  ├── Render  ───────────────  Django + DRF + WhiteNoise (Gunicorn)
  │      │
  │      ├── Neon         ───  PostgreSQL
  │      └── Cloudflare R2 ──  public listing media + private documents
  ▼
```

Nothing in this repository contains credentials. Every secret below is entered
in the Render/Vercel dashboards.

> **Order matters.** Create Neon first (Render needs the database), then Render
> (Vercel needs the API URL), then Vercel, then come back to Render to fill in
> the real frontend origins.

---

## A. Neon (PostgreSQL)

1. Create a free account at <https://neon.tech> and a project (pick the region
   closest to your Render region, e.g. Frankfurt for Europe).
2. Open **Dashboard → Connection Details** and copy the **connection string**
   for the `main` branch. It looks like:

   ```
   postgresql://USER:PASSWORD@ep-xxxx.eu-central-1.aws.neon.tech/neondb?sslmode=require
   ```

   Use the **pooled** connection string if Neon offers one; it keeps the free
   plan's connection limit comfortable.
3. Keep that string for Render. **Do not commit it.**

**SSL:** Neon requires TLS. Two equivalent options — pick one:

- keep `?sslmode=require` in `DATABASE_URL` (recommended), or
- remove the query parameter and set `DB_SSLMODE=require` in Render.

The Django settings parse either form (`core/settings.py::_database_config`).
`DATABASE_URL` wins over the discrete `DB_*` variables; you do **not** need to
fill `DB_NAME/DB_USER/...` when it is present.

**Migrations:** they run automatically at every deploy (`start.sh`). You can
also run them from a Render shell:

```bash
python manage.py migrate
```

**Reference data:** `start.sh` runs `load_categories` and `load_geography` on
every start. Both use `update_or_create`, so they are safe to repeat and never
delete rows. A fresh database therefore has categories and wilayas/communes
without a manual import.

---

## B. Render (backend)

### B.1 Create the service

1. Push the repository to GitHub (this branch is `deployment/production-readiness`;
   merge it to `main` first if Render should deploy from `main`).
2. In Render: **New → Web Service → Build and deploy from a Git repository**.
3. Select the repository and configure:

   | Field | Value |
   |---|---|
   | Name | `markethub-api` |
   | Region | same region as Neon if possible |
   | Branch | `main` (or your deployment branch) |
   | **Root Directory** | `backend` |
   | Runtime | **Python 3** |
   | Build Command | `bash build.sh` |
   | Start Command | `bash start.sh` |
   | Health Check Path | `/healthz/` |
   | Instance Type | Free |

   `render.yaml` at the repository root describes the same service if you prefer
   **New → Blueprint**; the manual form above always works.

4. `build.sh` runs `pip install -r requirements.txt` and
   `python manage.py collectstatic --noinput`.
5. `start.sh` runs `migrate`, the two idempotent seed commands, then
   `gunicorn core.wsgi:application --bind 0.0.0.0:$PORT` with **one worker**
   (`WEB_CONCURRENCY=1`) and 4 threads. One worker is deliberate: throttling,
   login backoff and OTP budgets use Django's in-process cache. Do not raise it
   without configuring Redis (`CACHE_BACKEND`/`CACHE_LOCATION`).

### B.2 Environment variables

Add these in **Render → your service → Environment**. Values in *italics* are
yours; everything else can be copied literally.

**Required**

| Variable | Example / value | Notes |
|---|---|---|
| `DEBUG` | `False` | Production posture; settings refuse unsafe config |
| `DJANGO_SECRET_KEY` | *(generate)* | ≥50 random chars: `python -c "from django.core.management.utils import get_random_secret_key; print(get_random_secret_key())"` |
| `ALLOWED_HOSTS` | `markethub-api.onrender.com` | Comma-separated. Add a custom domain here too. Never `*` |
| `DATABASE_URL` | `postgresql://...` | Neon string |
| `DB_SSLMODE` | `require` | Ignored if `DATABASE_URL` already contains `sslmode` |

**Frontend / cookies** (fill the Vercel URL after section C)

| Variable | Example |
|---|---|
| `CORS_ALLOWED_ORIGINS` | `https://markethub.vercel.app` |
| `CSRF_TRUSTED_ORIGINS` | `https://markethub.vercel.app` |
| `FRONTEND_URL` | `https://markethub.vercel.app` |
| `SITE_URL` | `https://markethub-api.onrender.com` |
| `AUTH_COOKIE_SAMESITE` | `None` *(default when `DEBUG=False`)* |
| `AUTH_COOKIE_SECURE` | `True` *(default)* |

Add every frontend origin you use (production domain and Vercel preview URLs
if you want previews to log in). Origins have **no trailing slash**, include
`https://`, and never contain `*` — settings reject both at boot.

**Media / R2** (section E)

| Variable | Example |
|---|---|
| `MEDIA_STORAGE_BACKEND` | `storages.backends.s3.S3Storage` |
| `AWS_STORAGE_BUCKET_NAME` | `markethub-media` |
| `AWS_ACCESS_KEY_ID` | *(R2 token id)* |
| `AWS_SECRET_ACCESS_KEY` | *(R2 token secret)* |
| `AWS_S3_ENDPOINT_URL` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `AWS_S3_REGION_NAME` | `auto` |
| `AWS_S3_ADDRESSING_STYLE` | `path` |
| `AWS_S3_CUSTOM_DOMAIN` | `pub-xxxxxxxx.r2.dev` or `cdn.example.com` |
| `PRIVATE_AWS_STORAGE_BUCKET_NAME` | `markethub-private` (public access **off**) |

`PRIVATE_MEDIA_STORAGE_BACKEND` is chosen automatically: when
`MEDIA_STORAGE_BACKEND` contains `s3`, identity documents use
`apps.media.private.PrivateS3Storage` with signed URLs, in the bucket named by
`PRIVATE_AWS_STORAGE_BUCKET_NAME`. That variable is **required** with an S3
media backend (settings refuse to boot otherwise): see section E.4 — the
documents must not share the publicly-routed listing bucket. The same `AWS_*`
credentials and endpoint are reused; only the bucket name differs.

**Optional but recommended**

| Variable | Value |
|---|---|
| `EMAIL_BACKEND` | `django.core.mail.backends.smtp.EmailBackend` |
| `EMAIL_HOST` / `EMAIL_PORT` / `EMAIL_USE_TLS` | `smtp.gmail.com` / `587` / `True` |
| `EMAIL_HOST_USER` / `EMAIL_HOST_PASSWORD` | your SMTP credentials / app password |
| `DEFAULT_FROM_EMAIL` | `noreply@yourdomain.com` |
| `SMS_BACKEND` | `apps.users.sms.HttpJsonSmsBackend` + `SMS_API_URL`, `SMS_API_KEY` |
| `WEB_CONCURRENCY` / `GUNICORN_THREADS` | `1` / `4` |
| `LOG_LEVEL` | `INFO` |

If you leave the email/SMS backends on their console defaults, verification
emails and OTP codes are only written to Render logs — fine for a demo, not for
real users.

### B.3 First deploy

1. Click **Create Web Service**. Watch the **Logs** tab: `pip install` →
   `collectstatic` → migrations → `load_categories` → `load_geography` →
   `Listening at: http://0.0.0.0:...`.
2. Open `https://<service>.onrender.com/healthz/`. Expected: `{"status": "ok"}`.
   A 502 during the first minutes usually means migrations are still running; a
   persistent 503 means the database is unreachable (check `DATABASE_URL`/SSL).
3. Create the admin account from **Shell**:

   ```bash
   python manage.py createsuperuser
   ```

4. Check `https://<service>.onrender.com/api/docs/` (Swagger) and
   `/admin/`.

### B.4 Free-tier behaviour

- The service **sleeps after ~15 minutes** without traffic. The next request
  takes 30–60 s to wake. `healthz` is only probed while the service runs.
- 512 MB RAM / shared CPU: one Gunicorn worker with 4 threads is the right fit.
- Logs are in **Render → Logs**; use `LOG_LEVEL=DEBUG` temporarily if needed.
- Deploys happen on push to the connected branch; environment-variable changes
  also trigger a restart.

---

## C. Vercel (frontend)

1. <https://vercel.com> → **Add New → Project** → import the same repository.
2. Configure:

   | Field | Value |
   |---|---|
   | Framework Preset | Next.js |
   | **Root Directory** | `frontend` |
   | Build Command | `npm run build` (default) |
   | Output Directory | `.next` (default) |
   | Install Command | `npm ci` (default) |

3. **Environment Variables** (Production *and* Preview):

   | Variable | Value |
   |---|---|
   | `NEXT_PUBLIC_API_URL` | `https://markethub-api.onrender.com/api/v1` |
   | `NEXT_PUBLIC_SITE_URL` | `https://markethub.vercel.app` |
   | `NEXT_PUBLIC_SITE_NAME` | `MarketHub` |
   | `NEXT_PUBLIC_MEDIA_HOSTS` | `https://pub-xxxxxxxx.r2.dev` (comma-separated if several) |
   | `NEXT_PUBLIC_ENABLE_SEARCH` | `true` |
   | `NEXT_PUBLIC_ENABLE_2FA` | `false` |

   `NEXT_PUBLIC_API_URL` **must include** `/api/v1` and be absolute. The app
   validates it at build time and fails with an actionable message otherwise.
   These values are inlined at build time: **after changing any `NEXT_PUBLIC_*`
   variable you must redeploy** (Deployments → ⋯ → Redeploy).

4. Deploy and copy the assigned URL (e.g. `https://markethub.vercel.app`).

---

## D. Connect frontend and backend

1. In **Render → Environment**, set:

   ```
   CORS_ALLOWED_ORIGINS=https://markethub.vercel.app
   CSRF_TRUSTED_ORIGINS=https://markethub.vercel.app
   FRONTEND_URL=https://markethub.vercel.app
   ```

   Save → Render restarts the service.
2. In **Vercel → Settings → Environment Variables**, confirm
   `NEXT_PUBLIC_API_URL=https://<render-service>.onrender.com/api/v1`, then
   **redeploy**.
3. Verify in the browser (DevTools → Network):
   - `POST /api/v1/auth/login/` → 200; response sets `access_token`,
     `refresh_token`, `mh_session`, `csrftoken`.
   - Those cookies have `Secure; HttpOnly` (except `mh_session`/`csrftoken`) and
     `SameSite=None`.
   - `POST /api/v1/auth/csrf/` → body contains `csrfToken` (the frontend cannot
     read the API-origin cookie).
   - A subsequent `POST` carries `X-CSRFToken` and succeeds.
   - `GET /api/v1/auth/profile/` returns the user (cookie auth works
     cross-site).
4. If login loops or writes 403:
   - `CSRF_TRUSTED_ORIGINS`/`CORS_ALLOWED_ORIGINS` must exactly match the
     browser origin (`https://`, no trailing slash).
   - `AUTH_COOKIE_SAMESITE` must be `None` and `AUTH_COOKIE_SECURE=True`.
   - The Vercel deployment must be the URL you configured (preview URLs differ).

---

## E. Cloudflare R2 (media)

### E.1 Bucket

1. Cloudflare dashboard → **R2** → **Create bucket**, name `markethub-media`
   (region: automatic).
2. **Settings → Public access**: either enable the **r2.dev** subdomain (fine
   for development) or connect a custom domain (recommended). Copy the host:
   use the bare hostname (`pub-xxxx.r2.dev`) for `AWS_S3_CUSTOM_DOMAIN`, and the
   full origin with the scheme (`https://pub-xxxx.r2.dev`) for
   `NEXT_PUBLIC_MEDIA_HOSTS`.

### E.2 API token

1. R2 → **Manage R2 API Tokens → Create API token**.
2. Permissions: **Object Read & Write**, scoped to the bucket.
3. Copy the **Access Key ID** and **Secret Access Key** into Render
   (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`). The endpoint is
   `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`.
4. These credentials are only stored in Render's environment, never in Git.

### E.3 CORS on the bucket

The browser uploads nothing directly to R2 (Django proxies uploads), but images
are **read** from the public host, so no CORS rule is required for `<img>` /
`next/image`. If you later enable presigned direct uploads, allow:

```json
[
  {
    "AllowedOrigins": ["https://markethub.vercel.app"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

### E.4 Public vs private media

- **Public listing media** → the bucket above, served by the r2.dev host or CDN,
  content-addressed paths (`listings/<uuid>/card.webp`), one-year immutable
  cache.
- **Private verification documents** → a **second bucket** named in
  `PRIVATE_AWS_STORAGE_BUCKET_NAME`, whose **public access is disabled** (no
  r2.dev host, no custom domain). `PrivateS3Storage` reuses the same endpoint
  and credentials but a different bucket, sets `default_acl=None` (R2 has ACLs
  disabled), signs every read for five minutes and forces
  `custom_domain=None`, so it never generates a public URL. Locally the same
  alias is `backend/private_media/` (not served by `MEDIA_URL`). Admin links go
  through `/api/v1/trust/admin/verification-documents/...` (staff-only,
  `Cache-Control: private, no-store`).
- **Why a second bucket is mandatory:** a public r2.dev host serves *every*
  object in its bucket. Signing reads server-side does not change that. If you
  try to deploy with an S3 media backend and no private bucket, Django refuses
  to start (`ImproperlyConfigured`) instead of silently leaking documents.

---

## F. Quick verification checklist

```bash
# Backend
curl -s https://<render>.onrender.com/healthz/
curl -s -o /dev/null -w "%{http_code}\n" https://<render>.onrender.com/api/docs/
python manage.py check --deploy        # from a Render shell

# Frontend
curl -s -o /dev/null -w "%{http_code}\n" https://<vercel>/
```

Then in the UI: register → verify email (check Render logs if using the console
backend) → log in → reload (session restore) → create a listing with a photo →
confirm the photo URL points at the R2/CDN host → log out → log in again.

---

## G. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Deploy fails at `collectstatic` | Missing manifest entry for a hand-written asset | Set `STATICFILES_STORAGE_BACKEND=whitenoise.storage.CompressedStaticFilesStorage` |
| `ImproperlyConfigured: ALLOWED_HOSTS` | Empty/wildcard hosts | Set the exact Render hostname |
| `ImproperlyConfigured: ... origins` | Trailing slash, missing scheme, `*` | Use `https://app.vercel.app` exactly |
| Login works, next request 401 | Cookies not sent cross-site | `AUTH_COOKIE_SAMESITE=None`, `AUTH_COOKIE_SECURE=True`, `withCredentials` (already set) |
| Writes 403 after login | CSRF origin/token mismatch | `CSRF_TRUSTED_ORIGINS` matches Vercel origin; frontend redeployed against the right API URL |
| Images 400 from optimizer | Host not in `NEXT_PUBLIC_MEDIA_HOSTS` | Add the R2 public host and redeploy Vercel |
| Images 404, DB fine | Uploads went to ephemeral disk | Check `MEDIA_STORAGE_BACKEND`/`AWS_*` on Render |
| 503 on `/healthz/` | DB unreachable | Check `DATABASE_URL`, `sslmode`, Neon project state |
| 500 on verification upload | Private storage misconfigured | Check S3 settings; local disk uses `PRIVATE_MEDIA_ROOT` |
| First request after idle is slow | Render free-tier sleep | Expected; upgrade or ping periodically |
