# MarketHub — Deployment Checklist

Work top to bottom. Every box is something you can verify, not an assumption.

---

## 0. Repository preparation

- [ ] `git switch -c deployment/production-readiness` (never deploy straight
      from an unreviewed working tree).
- [ ] `git status` is clean; `backend/.env.local` and `frontend/.env.local` are
      **not** tracked (`git check-ignore -v backend/.env.local`).
- [ ] No secret in the diff: `git diff main... -- . ':!*.example' | Select-String -Pattern 'sk-|AKIA|password='`
      returns nothing meaningful.
- [ ] `backend/requirements.txt` contains `gunicorn`, `whitenoise`,
      `django-storages[s3]`.
- [ ] `render.yaml`, `backend/build.sh`, `backend/start.sh`, `.gitattributes`
      are committed; shell scripts are LF (`.gitattributes` enforces it).
- [ ] `python manage.py makemigrations --check --dry-run` → “No changes
      detected” (the `trust` migration for `document_file`/`selfie_file` is
      included).

## 1. Local verification (before touching any cloud service)

Backend (`cd backend`):

- [ ] `pip install -r requirements.txt -r requirements-dev.txt`
- [ ] `ruff check .` → pass
- [ ] `ruff format --check .` → pass
- [ ] `python manage.py check` → 0 issues
- [ ] `python manage.py collectstatic --noinput` → succeeds
- [ ] `python -m pytest` → all pass (coverage ≥ 60%)
- [ ] `python manage.py check --deploy` with a production-like environment:
      review the known `drf_spectacular` warnings documented in
      `DEPLOYMENT_AUDIT.md` §5 (they exist on `main` too).

Frontend (`cd frontend`):

- [ ] `npm ci`
- [ ] `npm run lint` (pre-existing warnings are acceptable; new errors are not)
- [ ] `npm run format:check`
- [ ] `npm test`
- [ ] `NEXT_PUBLIC_API_URL=https://example.com/api/v1 npm run build` → succeeds
- [ ] `NEXT_PUBLIC_API_URL=not-a-url npm run build` → fails with a message
      mentioning an absolute URL (proves the env guard).

## 2. Neon

- [ ] Free project created; region noted.
- [ ] Connection string copied (pooled if available).
- [ ] `sslmode=require` present either in the URL or `DB_SSLMODE`.
- [ ] Connection string **not** committed or pasted into an issue.

## 3. Cloudflare R2

- [ ] Public bucket `markethub-media` created.
- [ ] Public access enabled (r2.dev or custom domain) and the host copied.
- [ ] **Second** bucket `markethub-private` created with public access
      **disabled**.
- [ ] API token with Object Read & Write on both buckets; key id/secret copied.
- [ ] Endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` noted.

## 4. Render

- [ ] Web service created from the repository, root directory `backend`,
      Python 3, free plan.
- [ ] Build command `bash build.sh`; start command `bash start.sh`; health check
      `/healthz/`.
- [ ] Required env vars set: `DEBUG=False`, `DJANGO_SECRET_KEY`,
      `ALLOWED_HOSTS`, `DATABASE_URL`, `DB_SSLMODE=require`.
- [ ] Frontend origins set (can be filled after step 6):
      `CORS_ALLOWED_ORIGINS`, `CSRF_TRUSTED_ORIGINS`, `FRONTEND_URL`,
      `SITE_URL`.
- [ ] Media env vars set: `MEDIA_STORAGE_BACKEND`,
      `AWS_STORAGE_BUCKET_NAME`, `AWS_ACCESS_KEY_ID`,
      `AWS_SECRET_ACCESS_KEY`, `AWS_S3_ENDPOINT_URL`, `AWS_S3_REGION_NAME=auto`,
      `AWS_S3_ADDRESSING_STYLE=path` (or `auto`), `AWS_S3_CUSTOM_DOMAIN`,
      `PRIVATE_AWS_STORAGE_BUCKET_NAME=markethub-private`.
- [ ] `WEB_CONCURRENCY=1`, `GUNICORN_THREADS=4` (LocMem cache correctness).
- [ ] Deploy logs show: install → collectstatic → migrate → seeds → Gunicorn
      listening.
- [ ] `https://<service>.onrender.com/healthz/` → `{"status": "ok"}`.
- [ ] `https://<service>.onrender.com/api/docs/` loads.
- [ ] `python manage.py createsuperuser` run from the Render shell.
- [ ] `https://<service>.onrender.com/admin/` loads over HTTPS with CSS.

## 5. Vercel

- [ ] Project imported; root directory `frontend`; framework Next.js.
- [ ] `NEXT_PUBLIC_API_URL=https://<render>.onrender.com/api/v1` (both
      Production and Preview).
- [ ] `NEXT_PUBLIC_SITE_URL`, `NEXT_PUBLIC_SITE_NAME`,
      `NEXT_PUBLIC_MEDIA_HOSTS=https://<r2-public-host>` set.
- [ ] Build succeeds; deployment URL copied.
- [ ] After any `NEXT_PUBLIC_*` change: redeploy (values are build-time).

## 6. Connect the two

- [ ] Render `CORS_ALLOWED_ORIGINS=https://<vercel-domain>` (no trailing slash).
- [ ] Render `CSRF_TRUSTED_ORIGINS=https://<vercel-domain>`.
- [ ] Render `FRONTEND_URL=https://<vercel-domain>`.
- [ ] Render restarted after the env change.
- [ ] Vercel redeployed after confirming the API URL.

## 7. Authentication and CSRF (browser DevTools)

- [ ] Register a user; if SMTP is unset, the email is in the Render log.
- [ ] `POST /api/v1/auth/login/` → 200 and sets `access_token`,
      `refresh_token`, `mh_session`, `csrftoken`.
- [ ] `access_token`/`refresh_token` are `HttpOnly; Secure; SameSite=None`.
- [ ] `GET /api/v1/auth/csrf/` returns `csrfToken` in the JSON **body**.
- [ ] An unsafe request from the app carries `X-CSRFToken` and succeeds.
- [ ] Reload the page → still logged in (access cookie + refresh rotation).
- [ ] Logout → cookies cleared, protected pages redirect to login.
- [ ] A write without `X-CSRFToken` (e.g. curl with only the cookies) → 403.
- [ ] Browser console shows no CORS error on any API call.

## 8. Media

- [ ] Upload a listing photo in the app → 201 from `/media/images/`.
- [ ] The returned URL points at the R2/CDN host, not Render.
- [ ] The image renders (next/image accepts the host).
- [ ] Restart/redeploy Render → the image is still there (not ephemeral disk).
- [ ] Submit an ID photo on `/profile/verification` → 201, multipart.
- [ ] The owner’s response contains `document_file_url: ""`.
- [ ] Staff (`is_staff=True`) can download it from the admin/queue endpoint.
- [ ] An anonymous request to the private-document endpoint is 403/401.
- [ ] The private bucket has no public host (check in Cloudflare).

## 9. Database

- [ ] Fresh Neon DB gets all tables via `migrate` on first deploy.
- [ ] Categories and wilayas/communes exist (`/api/v1/catalog/categories/`,
      `/api/v1/geography/wilayas/`).
- [ ] Redeploying does not duplicate seeds (counts stable).
- [ ] No destructive command (`flush`, `dropdb`, `migrate zero`) exists in
      `start.sh`.
- [ ] A second environment (staging) uses a separate Neon branch/DB.

## 10. Production hardening & final pass

- [ ] `DEBUG=False` confirmed in Render env.
- [ ] `DJANGO_SECRET_KEY` random, ≥50 chars, not reused.
- [ ] `ALLOWED_HOSTS` contains only the real host(s), no `*`.
- [ ] CORS/CSRF lists contain only real origins, no `*`, no trailing slash.
- [ ] HSTS enabled (default with `DEBUG=False`); site fully HTTPS.
- [ ] `/healthz/` returns 503 if the DB is stopped (spot-check or trust the
      implementation).
- [ ] Free-tier sleep understood: first request after idle may take ~1 min.
- [ ] Error pages do not expose tracebacks (`DEBUG=False`).
- [ ] `pip-audit` / `npm audit` reviewed; no unexplained high/critical.
- [ ] A backup/export of Neon data exists before real user data accumulates.
- [ ] Documentation updated with the actual URLs and any deviations
      (`DEPLOYMENT.md`).
