# MarketHub — Deployment Audit

**Scope:** prepare the existing repository for a free-tier deployment on
**Vercel** (Next.js) + **Render** (Django/DRF) + **Neon** (PostgreSQL), with
**WhiteNoise** for static files and **Cloudflare R2** (S3-compatible) for user
uploads.

**Method:** repository inspection only at first (settings, URLs, middleware,
authentication, cookies, CORS/CSRF, media pipeline, Next.js config, env files,
CI, migrations, management commands), followed by code changes on
`deployment/production-readiness`. Nothing was deployed and no external account
was created.

Legend: **FIXED** = code changed on this branch · **EXTERNAL** = you must
configure a service · **OPEN** = known limitation, documented rather than
silently patched.

---

## 1. Confirmed existing architecture

| Layer | What exists |
|---|---|
| Backend | Django + Django REST Framework, API under `/api/v1/`, versioned router, `drf-spectacular` docs at `/api/docs/` and `/api/redoc/` |
| Auth | SimpleJWT with **HttpOnly cookies** (`access_token`, `refresh_token`), readable `mh_session` hint, custom `CookieJWTAuthentication`, CSRF double-submit for cookie-authenticated unsafe requests, Bearer header still supported for API clients |
| Database | PostgreSQL via `psycopg2`, `DB_*` environment variables, SQLite not used by the project settings |
| Static | `STATIC_ROOT = backend/staticfiles`, only `static/admin/css/custom_admin.css` is custom; admin assets come from Django |
| Media | `apps.media` pipeline: sniff MIME, strip EXIF, resize to WebP variants, perceptual hash, LQIP; files written through Django's default storage (`MEDIA_STORAGE_BACKEND`, local disk by default) |
| Trust | `SellerVerification` referenced listing `Image` rows for ID/selfie documents (public media pipeline) |
| Frontend | Next.js App Router, axios client with `withCredentials`, i18n via `next-intl`, image optimizer locked to the API origin + `NEXT_PUBLIC_MEDIA_HOSTS` |
| CI | GitHub Actions: ruff, Django checks, migrations check, pytest + coverage, `check --deploy`, frontend lint/format/test/build, security audits |
| Deploy files | None (no `render.yaml`, no Procfile, no start script, no health endpoint) |

Existing tests at audit time: 675 backend tests (88% coverage), 168 frontend
unit tests, 13 Playwright tests.

---

## 2. Critical deployment blockers

### FIXED — 2.1 No production WSGI server or static serving

`requirements.txt` had no Gunicorn/WhiteNoise; nothing ran `collectstatic`; the
site would boot on Render's default command with `DEBUG=False` and serve no
admin CSS. **Fix:** added `gunicorn`, `whitenoise`, `django-storages[s3]`;
WhiteNoise middleware immediately after `SecurityMiddleware`;
`CompressedManifestStaticFilesStorage` by default; `build.sh` runs
`collectstatic`, verified locally (157 copied, 456 post-processed).

### FIXED — 2.2 Media on Render's ephemeral disk

The default storage was local disk. Anything uploaded through the existing
pipeline disappears on redeploy/restart. **Fix:** `MEDIA_STORAGE_BACKEND` now
accepts `storages.backends.s3.S3Storage` with R2-ready options (`s3v4`
signature, `default_acl=None`, path addressing, cache-control, public or signed
URLs). Local disk remains the development default.

### FIXED — 2.3 Identity documents went to the public media bucket

Verification uploads used the same `Image` pipeline/paths as listing photos, so
a document could be served by the public media URL forever, including after
review. **Fix:** new private storage alias plus `document_file` / `selfie_file`
fields on `SellerVerification`; uploads are multipart on
`POST /trust/verification/`, stored via `process_private()` (same MIME/size/
dimension/EXIF guarantees), never written to the public bucket, and readable
only through staff-only signed URLs or
`/trust/admin/verification-documents/<name>/`. S3 deployments must provide a
**second, non-public bucket** (`PRIVATE_AWS_STORAGE_BUCKET_NAME`); settings
refuse to boot with an S3 media backend and no private bucket, because a public
r2.dev host would expose any object in the shared bucket. The legacy `Image`
FKs remain for rows submitted before this change.

### FIXED — 2.4 Cross-site CSRF could not work

The frontend read the `csrftoken` cookie with `js-cookie`. On a Vercel→Render
deployment that cookie belongs to the API origin and is unreadable by
JavaScript, so every unsafe request would 403 once cookies became `SameSite=None`.
**Fix:** `/auth/csrf/` and the login response now return `csrfToken` in the
JSON body; the axios client caches it in memory, uses it for `X-CSRFToken`, and
invalidates the cache on logout. Tests cover both the cookie and body paths.

### FIXED — 2.5 `SameSite=Lax` breaks cookie auth between Vercel and Render

`AUTH_COOKIE_SAMESITE` defaulted to `Lax`; the browser would never send the JWT
to another site. **Fix:** with `DEBUG=False` it defaults to `None` (with
`AUTH_COOKIE_SECURE=True`), and settings refuse to boot if `None` is requested
without `Secure`. `CSRF_COOKIE_SAMESITE` follows the same rule.

### FIXED — 2.6 `next.config.js` rejected R2 object keys

The image optimizer only allowed `/media/**` on media hosts, but S3/R2 keys are
`/listings/<uuid>/card.webp`. **Fix:** API origin keeps `/media/**`; configured
media hosts allow `/**`, matching what `lib/media.js` already considered
optimisable. `NEXT_PUBLIC_API_URL` is now validated as an absolute versioned URL
at boot/build with an actionable error.

### FIXED — 2.7 No database URL/SSL support

Neon provides a single `DATABASE_URL` with `sslmode=require`. Only discrete
`DB_*` values were read. **Fix:** `DATABASE_URL` parsing (percent-encoded
credentials, query `sslmode`), `DB_SSLMODE`, `DB_CONN_MAX_AGE`,
`DB_CONN_HEALTH_CHECKS`; `DB_*` remains the fallback. No credentials committed.

### FIXED — 2.8 No startup sequence or health check

**Fix:** `backend/start.sh` runs migrations, then the two idempotent seed
commands (`load_categories`, `load_geography`, both `update_or_create`), then
Gunicorn on `$PORT`. `build.sh` installs and collects static. `/healthz/`
performs `SELECT 1` and answers 503 when the database is unreachable.
`render.yaml` documents the exact Render service shape.

### FIXED — 2.9 Production misconfiguration failed silently

Defaults pointed at localhost; an empty `ALLOWED_HOSTS`, a wildcard CORS origin
or a trailing slash would surface only as mystery browser errors. **Fix:**
settings raise `ImproperlyConfigured` with the variable name when `DEBUG=False`
and hosts/origins are empty, wildcarded, schemeless or malformed, or when
`SameSite=None` lacks `Secure`.

---

## 3. Security findings

| # | Finding | Status |
|---|---|---|
| 3.1 | `CORS_ALLOW_CREDENTIALS=True` requires explicit origins; a wildcard would be unsafe | **Guarded**: production validation rejects `*`; defaults remain localhost |
| 3.2 | Cross-site cookies must stay HttpOnly + Secure + None | **FIXED**: HttpOnly unchanged, Secure defaults on with `DEBUG=False`, None default in split-site mode |
| 3.3 | CSRF must remain enforced for cookie auth | **Preserved**: no middleware removed; `CookieJWTAuthentication` still enforces CSRF on unsafe cookie requests; Bearer requests remain exempt by design |
| 3.4 | Private documents could be publicly enumerable | **FIXED**: separate storage alias, staff-only download, traversal check, `Cache-Control: private, no-store` |
| 3.5 | `DEBUG=False` + placeholder secret could boot | **Already guarded** (Phase 7); left intact |
| 3.6 | Upload validation (MIME/dimensions/decompression bomb/scanner hook) | **Preserved**; private path reuses `_open_and_validate` |
| 3.7 | `.env.local` contains a real local DB password | Not tracked (`git check-ignore` verified by `.gitignore` rules for `.env*`); never committed |
| 3.8 | Dependency vulnerabilities | CI runs `pip-audit`; run it before publishing |
| 3.9 | Admin at `/admin/` on a public host | **EXTERNAL**: create a superuser with a strong password, keep CSRF/hosts strict; optionally restrict by IP at the proxy |

---

## 4. Required external configuration (not creatable from the repository)

1. **Neon** project + connection string (`DATABASE_URL`, `DB_SSLMODE=require`).
2. **Render** web service (Python 3.12, root `backend`, build/start scripts,
   health check `/healthz/`, free plan).
3. **Vercel** project (root `frontend`, `NEXT_PUBLIC_API_URL` pointing to the
   Render URL, optional `NEXT_PUBLIC_MEDIA_HOSTS`).
4. **Cloudflare R2** bucket + API token with Object Read & Write, public bucket
   URL or custom domain, CORS for the Vercel origin.
5. Real **SMTP** and **SMS/WhatsApp** providers if you want real email/OTP
   delivery (console backends work but only log messages).
6. A Django **superuser** and, if you enable moderation, staff accounts.

Exact steps and variable names are in `DEPLOYMENT.md`.

---

## 5. Issues that cannot be fully resolved here

1. **`manage.py check --deploy` is not clean on `main` either.** Fifteen
   `drf_spectacular.W001/W002` warnings are emitted during deployment checks
   (AnonymousUser querysets, `RecentSearchesView` without a serializer). They
   predate this branch and are unrelated to deployment settings; fixing them
   means touching schemas of ~10 views, which is outside a deployment change.
   The command still exits non-zero; do not treat a green deploy as a clean
   `--deploy` gate until those views are annotated.
2. **LocMem cache on the free tier.** Throttling, login backoff, OTP budgets and
   idempotency replay live in process memory. `start.sh` therefore runs **one**
   Gunicorn worker (`WEB_CONCURRENCY=1`, threads for concurrency). Scaling to
   multiple workers/dynos needs Redis (`CACHE_BACKEND`/`CACHE_LOCATION`).
3. **Free-tier sleep.** Render free services sleep after inactivity; the first
   request after a sleep can take ~50 s. The health check does not prevent it.
4. **Neon connection limits** on the free plan: keep `DB_CONN_MAX_AGE=0` unless
   you measure otherwise.
5. **Verification of real R2/SMTP/SMS calls** requires credentials; only local
   filesystem storage, CORS/CSRF logic and the private download flow were
   exercised.
6. **Existing verification rows** keep their public `document_image` references.
   They are not automatically migrated to private storage; migrate or purge them
   manually if they are real documents (never expose the old bucket publicly).

---

## 6. What was verified locally

| Check | Result |
|---|---|
| `ruff check .` / `ruff format --check .` | pass |
| `python manage.py check` | pass (0 issues) |
| `python manage.py makemigrations --check --dry-run` | no missing migrations |
| `python manage.py collectstatic --noinput` | pass (manifest storage) |
| `python manage.py check --deploy` (production env) | 15 pre-existing drf-spectacular warnings, same as `main` |
| Backend test suite | see final report (full run after fixes) |
| `npm run lint` | pass (pre-existing warnings only) |
| `npm run format:check` | pass |
| `npm test` | see final report |
| `npm run build` with production-style `NEXT_PUBLIC_API_URL` | pass |
| Production settings fail-fast (bad origin, empty hosts) | covered by settings/build checks and manual runs |
