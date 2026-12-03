# Final Pre-Deployment Review — `deployment/production-readiness`

**Reviewed branch:** `deployment/production-readiness` @ `a1432fa`
**Base:** `main` @ `c68978f`
**Range:** 7 commits, 33 files, +1766 / −117
**Review type:** Independent security and deployment-readiness review (re-run, not a review of the previous agent's conclusions)
**Repository state:** The seven deployment commits are unchanged at `a1432fa`. The review fixes described below are **uncommitted working-tree changes**. No commits, merges, pushes or deployments were performed. Temporary browser probes are removed before hand-off.

**Status of this revision:** all code-level blockers and high-priority findings from the original review (C1–C3, H1–H4) are fixed in the working tree and covered by regression tests. A new blocker found during the two-origin browser probe (C4: an expired `access_token` cookie blocked CSRF bootstrap, refresh and login) is also fixed. Live R2/SMTP/SMS/Render/Vercel/Neon integration and the production legacy-document migration remain **NOT EXECUTED** because credentials/access and legal approval are not available.

Commits reviewed:

| Commit | Subject |
| --- | --- |
| `5ea0540` | chore(deploy): add gunicorn, whitenoise and S3 storage dependencies |
| `81f982a` | feat(deploy): production settings, WhiteNoise, R2 media and private storage |
| `9bcdc79` | feat(trust): keep verification documents in private storage |
| `aefddb9` | feat(auth): return the CSRF token in the body for cross-site clients |
| `c179595` | feat(deploy): add health check, startup scripts and Render blueprint |
| `ae4b8d7` | fix(frontend): validate env URLs and optimise bucket-hosted media |
| `a1432fa` | docs(deploy): add audit, deployment guide and checklist |

---

## 1. Overall assessment

**Verdict: SAFE TO COMMIT AND OPEN A PR; NOT YET SAFE TO DEPLOY UNTIL THE EXTERNAL/STAGING CHECKS IN §8 ARE COMPLETE.**

The branch contains a substantial amount of good work: the private-document upload pipeline validates and re-encodes images, stores them through a dedicated private storage alias, denies owner/other-user downloads, rejects traversal attempts, signs S3 URLs for five minutes, and fails production startup if an S3 media backend is configured without a private bucket. Migrations are additive and reversible, seeds are idempotent, and the frontend unit suite and production build pass.

The original review found four areas that were not safe to ship:

1. Identity and store documents could still be submitted through the **public listing-media pipeline** (`document_image_id` / `selfie_image_id`), placing them in the publicly routed bucket.
2. Cross-site session restore and JWT refresh were gated on a cookie (`mh_session`) that JavaScript on the frontend origin cannot read. After a reload the UI lost the user; after the 60-minute access token expired the app could not refresh.
3. Cross-site logout returned 200 but did **not** clear the auth cookies, leaving the access token usable for up to 60 minutes.
4. A two-origin Chromium probe (not covered by the original review) showed that an expired/invalid `access_token` cookie made DRF raise 401 before public views ran. `/auth/csrf/` failed, so a reloaded tab could not refresh; a stale cookie could also block login itself.

All four are fixed in the working tree. The fixes are covered by 688 backend tests, 172 frontend tests, and a passing real-Chromium split-origin probe. The remaining blockers are operational, not code-level: live storage/email/SMS checks, a staging deployment with the real Vercel + Render domains, and the backed-up, audited migration of historical public documents (§7). Until those are done, the branch should not be deployed to production.

---

## 2. Critical vulnerabilities / release blockers

### C1 — Legacy public-media path is still open for identity and store documents — **FIXED**

**Files:** `backend/apps/trust/serializers.py` (lines 24–58 and 61–92), `backend/apps/trust/views.py` (`MyVerificationView`, `MyStoreVerificationView`), `backend/apps/trust/services.py` (`submit_identity_verification`, `submit_store_verification`)

At review time, `VerificationCreateSerializer` exposed and accepted `document_image_id` and `selfie_image_id` as `PrimaryKeyRelatedField(queryset=Image.objects.all())`, and `StoreVerificationCreateSerializer` accepted `document_image_id`. The service wrote those FKs to `document_image` / `selfie_image` and only processed `document_upload` / `selfie_upload` when present. The legacy `Image` rows are stored by the public media pipeline (`listings/...`) and served by the public API/media host/CDN.

**Confirmed by an independent probe (expected-failure test):**

```
POST /api/v1/trust/verification/  {"document_image_id": <own image pk>, "document_type": "ID_CARD"}
→ 201 Created
row.document_image_id == image.pk
row.document_file.name == ""
row.document_image.file.name.startswith("listings/")
```

An authenticated user can therefore submit an ID card or passport into the public bucket through the documented API, and the request is accepted. The serializer only checks that the image belongs to the caller — not that it is private. This defeats the central security property the branch claims to add. The same applies to commercial-register documents for stores.

**Fix applied (working tree):**

- `VerificationCreateSerializer` and `StoreVerificationCreateSerializer` no longer expose `document_image_id` / `selfie_image_id`; both flows require `document_upload`.
- `submit_identity_verification` / `submit_store_verification` clear the legacy public FKs on every submission and only write the private `document_file` / `selfie_file`.
- `VerificationSerializer` no longer outputs public `document_image` / `selfie_image` objects or URLs.
- The legacy JSON request now returns `400 validation_error` with a `document_upload` detail and creates no row.
- Existing public objects are **not** deleted; they remain for the backup-first migration in §7.

**Regression tests:** `test_identity_verification_rejects_the_legacy_public_image_path`, `test_store_verification_requires_a_private_document`, `test_store_verification_stores_its_document_privately`, and the multipart identity/store flows in `apps/trust/tests/test_trust_api.py` (all pass).

### C2 — Cross-site session restore and token refresh never run — **FIXED**

**Files:** `frontend/src/context/AuthContext.js` (`checkAuth`), `frontend/src/lib/api.js` (response interceptor), `backend/apps/users/cookies.py` (`mh_session`)

At review time, both `AuthContext.checkAuth` and the axios 401 interceptor required `Cookies.get('mh_session')` before doing anything. `mh_session` is set by the API on the **API origin**. In the deployed split-origin setup (`*.vercel.app` frontend, `*.onrender.com` API) it is host-scoped to the API and unreadable from the frontend. On the same-site dev setup it happened to work, which is why unit tests passed.

**Confirmed with real Chromium against two origins (`127.0.0.1:3000` frontend, `localhost:8000` API):**

```
AFTER_LOGIN_GREETING true
FRONTEND_DOCUMENT_COOKIE "mh_locale=en"          # no mh_session
AFTER_RELOAD_GREETING false
BROWSER_FETCH_PROFILE [200, "{\"id\":1,...}"]    # cookies still valid
COOKIES: mh_session domain=localhost, access_token domain=localhost,
         refresh_token domain=localhost, csrftoken domain=localhost
```

The user is logged in (a browser `fetch` to `/auth/profile/` returns 200), but the React app cannot see the hint and therefore never calls `getProfile()` on mount. The same gate prevents the 401 interceptor from attempting a refresh; with `ACCESS_TOKEN_LIFETIME = 60 minutes`, a normal user loses the session mid-use after an hour and is never redirected. This is a release blocker for the documented deployment, even though no data is exposed.

**Fix applied (working tree):**

- `AuthContext.checkAuth` now always probes `/auth/profile/` with `{ skipAuthRedirect: true }`; the unreadable `mh_session` gate and the client-side cookie deletion are gone.
- The axios interceptor refreshes once on any 401 (using a single shared `refreshPromise` so concurrent 401s do not rotate the refresh token twice), skips refresh for endpoints whose 401 means bad credentials, and does not redirect on a bootstrap probe.
- `getProfile` accepts a request config, so the bootstrap can opt out of the hard redirect.

**Regression tests:** `AuthContext.test.jsx` (probe even without hint, restore from HttpOnly cookies, stay anonymous on 401), `api.test.js` (refresh without hint, no refresh for failed login, silent bootstrap), and the real two-origin Chromium probe below (all pass).

### C3 — Cross-site logout does not clear the session cookies — **FIXED**

**Files:** `backend/apps/users/cookies.py` (`clear_auth_cookies`), `backend/apps/users/views.py` (`logout`)

At review time, the cookies were set with `SameSite=None; Secure` in production but `clear_auth_cookies` called `response.delete_cookie(name, path=...)` **without** `samesite`/`secure`. Chromium rejects a cross-site `Set-Cookie` that does not carry `SameSite=None; Secure`, so the deletion was silently ignored. The refresh token is blacklisted server-side, but the access token (valid 60 minutes, stateless JWT) remains in the browser; the refresh cookie also remains present, although unusable.

**Confirmed in the browser probe:**

```
POST /auth/logout/ with a valid CSRF token → 200
COOKIES_AFTER_LOGOUT: refresh_token, csrftoken, mh_session, access_token all still present
GET /auth/profile/ after logout → 200
```

On a shared browser this is a logout failure, not just a cosmetic bug.

**Fix applied (working tree):**

```python
kwargs = {"samesite": settings.AUTH_COOKIE_SAMESITE}
response.delete_cookie(ACCESS_COOKIE, path="/", **kwargs)
response.delete_cookie(REFRESH_COOKIE, path=REFRESH_COOKIE_PATH, **kwargs)
response.delete_cookie(SESSION_HINT_COOKIE, path="/", **kwargs)
```

Django 6.1's `delete_cookie()` signature is `(key, path="/", domain=None, samesite=None)` and derives `Secure` automatically for `SameSite=None`; passing an unsupported `secure=` argument raised `TypeError` on every logout and was removed. The real two-origin Chromium probe now confirms logout deletes `access_token`, `refresh_token` and `mh_session`, and `/auth/profile/` returns 401 afterwards.

**Regression test:** `test_logout_deletes_cookies_with_the_cross_site_attributes` (asserts empty value, `Secure`, `SameSite=None`).

### C4 — An expired access cookie blocked CSRF bootstrap, refresh and login — **FIXED**

Discovered by the real-Chromium probe after the original review fixes. The browser sends `access_token` on every request to the API. `CookieJWTAuthentication` validated the cookie before the view ran and raised `InvalidToken` on an expired/corrupt value. Consequences:

- `GET /api/v1/auth/csrf/` → 401, so `ensureCsrfToken()` could not obtain a token after a reload.
- `POST /api/v1/auth/token/refresh/` → 403 (missing CSRF), so the session could not repair itself.
- `POST /api/v1/auth/login/` and other public endpoints also 401'd while the stale cookie was present, which could lock a user out until they cleared cookies manually.

**Fix applied:** `CookieJWTAuthentication` now treats an invalid/expired **cookie** token as anonymous (`return None`). Protected views still reject it via `IsAuthenticated`; the bearer-header path still returns the precise 401 because that caller explicitly presented the token.

**Regression tests:** `test_stale_access_cookie_does_not_block_public_endpoints` (csrf 200, products 200, login 200, profile 401) and `test_invalid_access_cookie_still_allows_a_cookie_refresh` (csrf 200 → refresh 200 → profile 200). The two-origin Chromium probe also forces an invalid access cookie, reloads, and confirms the token rotates and the user is restored.

---

## 3. High-priority issues

### H1 — `staff_download_url()` raises `NoReverseMatch`; admin/private URLs 500 on filesystem storage — **FIXED**

**File:** `backend/apps/media/private.py` line 27

```python
return reverse("trust:private-document", kwargs={"name": name})
```

The API is included as `include((API_V1_URLPATTERNS, "v1"))`, and `apps/trust/urls.py` has no `app_name`. The registered name is `v1:private-document`; there is no `trust` namespace. Consequences:

- `PrivateFileSystemStorage.url()` raises `NoReverseMatch` on every call.
- `private_url()` catches the storage exception and then calls the same broken fallback, so it still raises.
- The staff admin verification queue (`GET /api/v1/trust/admin/verifications/`) returns **500** when it tries to serialize `document_file_url` on private filesystem storage. Confirmed with a real request:

```
NoReverseMatch: 'trust' is not a registered namespace
at apps/trust/serializers.py:138 → apps/trust/models.py:141
```

- Django admin's readonly `document_file` / `selfie_file` fields fail the same way in local/private-filesystem deployments.

Production with a correctly configured R2 private bucket uses the signed-URL branch and is unaffected, but local QA, any non-S3 deployment, and the error fallback are broken. A one-line correction was applied temporarily and verified via `manage.py shell`:

```python
reverse("v1:private-document", kwargs={"name": "verification/x.jpg"})
→ /api/v1/trust/admin/verification-documents/verification/x.jpg/
```

**Fix applied:** `staff_download_url()` now uses `reverse("v1:private-document")` with a `NoReverseMatch` fallback to `reverse("private-document")`, mirroring `apps/media/storage.py`. Storage URL failures are logged before falling back.

**Regression tests:** the staff queue renders a local private URL (`test_staff_queue_renders_the_local_private_document_url`), alongside the existing staff/owner/traversal download tests. All pass.

### H2 — Replaced private documents are deleted before the database commits — **FIXED**

**File:** `backend/apps/trust/services.py` (`_replace_private_file`, lines 71–77)

```python
old_name = ...
new_name = _store_private_upload(upload)
if new_name and old_name and old_name != new_name:
    delete_private_file(old_name)   # happens inside transaction.atomic()
return new_name
```

The old object is removed before `verification.save()` and before the transaction commits. If the subsequent save, audit insert or commit fails, the database still points at the deleted object and the document is unrecoverable. Storage writes cannot be rolled back by `transaction.atomic()`.

**Fix applied:** deletion is deferred with `transaction.on_commit(lambda: delete_private_file(old_name))`, so the old object survives until the row update actually commits. The “new upload stored, transaction rolls back” case is left to a future orphan sweep; nothing deletes the only durable copy before commit.

**Regression test:** `test_replacing_a_document_deletes_the_old_file_only_after_commit` captures the `on_commit` callback, asserts the old file still exists before it runs, then asserts it is gone after. Passes.

### H3 — Health check can return 301 under `SECURE_SSL_REDIRECT` — **FIXED (local; Render probe still unverified)**

**Files:** `backend/core/views.py`, `backend/core/settings.py`, `render.yaml`

With `DEBUG=False`, `SECURE_SSL_REDIRECT` defaults to `True`, and `SECURE_PROXY_SSL_HEADER` trusts `X-Forwarded-Proto: https`. A plain request without that header returns **301** (verified with Django's test client). `render.yaml` uses `/healthz/` as the Render health check path. Render's internal probe header behaviour was **not verified live**; if the probe does not send `X-Forwarded-Proto: https`, the health check will see a redirect rather than 200 and the service may be marked unhealthy or restart.

**Fix applied:** `SECURE_REDIRECT_EXEMPT = [r"^healthz/$"]` is set after `SECURE_PROXY_SSL_HEADER`, so `/healthz/` answers directly regardless of scheme while user-facing routes keep the redirect.

**Regression tests:** `test_health_check_is_exempt_from_the_https_redirect` (settings regex) and `test_healthz_is_not_redirected_to_https` (real request with `SECURE_SSL_REDIRECT=True`) both pass. Whether Render's probe sends the forwarded-proto header remains a staging check, not a code assumption.

### H4 — Store verification can be submitted with no document, and still accepts public images — **FIXED**

`StoreVerificationCreateSerializer.validate()` only required a commercial-register number or NIF, so a request with no evidence created a PENDING row. It also accepted the legacy public `document_image_id` (part of C1).

**Fix applied:** both the serializer and `submit_store_verification` now require a private `document_upload`; the verification page gained a store-document file input and submits multipart FormData. The legacy public image path is gone.

**Regression tests:** `test_store_verification_requires_a_private_document`, `test_store_verification_stores_its_document_privately`, and the frontend multipart trust-API test all pass.

---

## 4. Medium and low priority issues

| # | Severity | Issue | Recommendation |
| --- | --- | --- | --- |
| M1 | Medium — **fixed** | `VerificationSerializer` exposed `document_image` / `selfie_image` via `ImageSerializer`, including public URLs for legacy rows. | Fields removed from API output; model FKs remain only for the migration window. |
| M2 | Medium — **pending** | Existing public identity/commercial documents are not migrated or invalidated. Closing the write path does not remove objects already in `listings/`. | Execute the plan in §7; assume prior exposure and assess notification obligations. |
| M3 | Medium — **fixed** | `private_url()` swallowed storage exceptions and then called the broken fallback (H1). | Logs the storage failure, then uses the corrected view URL fallback. |
| M4 | Low — **fixed** | No automated test covered cross-origin cookies, logout deletion, session restore, token refresh, or the private URL reverse. | Added unit/regression tests plus a real two-origin Chromium probe (kept out of the committed tree). |
| M5 | Low | `check --deploy` exits 1 with 15 `drf_spectacular.W001/W002` warnings. The same 15 warnings occur on `main`; not a branch regression. | Track separately; do not block this branch on them. |
| M6 | Low | The public `Vector`/listing media objects and legacy `Image` rows are never deleted automatically, by design. | Never auto-delete; use the audited, backed-up migration in §7. |
| M7 | Low | `DEFAULT_FROM_EMAIL`/SMTP defaults to console in `render.yaml`; production email will not actually send until configured. Expected for a smoke deployment, but user-facing verification emails will not arrive. | Document as a launch prerequisite; configure SMTP before inviting users. |

Positive findings from the review:

- Upload validation is sound: magic-byte/Pillow decoding, dimension and byte limits (11 MB probe → 413), invalid MIME → 400, re-encode strips EXIF, no public variants, single private object.
- Private S3 storage config is correct in construction: dedicated `PRIVATE_AWS_STORAGE_BUCKET_NAME`, `querystring_auth=True`, `querystring_expire=300`, `custom_domain=None`, no public host in the signed URL, `X-Amz-Expires=300`.
- `PrivateDocumentView` is staff-only; owner and other users receive 403, anonymous is refused, traversal probes (`../`, encoded, backslash, absolute) return 404, missing object 404, response is `Cache-Control: private, no-store`, and staff streaming works.
- Production fail-fast works: S3 media with an empty private bucket name raises `ImproperlyConfigured` at startup.
- `.gitattributes` stores shell scripts as LF; `.env.local` and `backend/private_media/` are ignored; no secret files are tracked in the diff.
- The documented backend variables (`DATABASE_URL`, `DB_SSLMODE`, `DB_CONN_MAX_AGE`, `SITE_URL`, `FRONTEND_URL`, storage/S3, JWT, throttle, media and email settings) are read by `core/settings.py` or the shell scripts; the documented frontend variables are read by `src/lib/env.js`. No required documented variable was found to be ignored.
- No credential or token leakage was observed in the API responses or the failed-auth logs inspected during this review.

---

## 5. Tests and actual results

### 5.1 Executed checks

| Check | Command / method | Result | Classification |
| --- | --- | --- | --- |
| Backend full suite | `python -m pytest -q` (PostgreSQL, coverage gate) | **688 passed**, 869 warnings, 14:30, coverage 88.4% | **Passed** |
| Backend targeted deployment suites | trust private/API, auth, health, settings, locale | All passed in the final targeted runs | **Passed** |
| Frontend unit tests | `npm test -- --run` | **172 passed**, 24 files | **Passed** |
| Frontend production build | `npm run build` after stopping the dev server | Build completed; route table emitted | **Passed** |
| Frontend formatting | `npm run format:check` | All files Prettier-clean | **Passed** |
| Frontend lint | `npm run lint` | Warnings only (pre-existing `img`/hook warnings), no errors | **Passed with warnings** |
| Django checks | `manage.py check` | 0 issues (unchanged by fixes) | **Passed** |
| Migration drift | `makemigrations --check --dry-run` | No changes detected | **Passed** |
| Local dev DB migration | `manage.py migrate --noinput` | Applied `trust.0002` (additive `document_file`/`selfie_file`) | **Passed** |
| Migration 0002 reversibility | `migrate trust 0001` then `migrate trust` on temp DB | Unapply and re-apply both OK | **Passed** |
| Seed idempotency | `load_categories`, `load_geography` twice | Stable counts `23 / 45 / 69 / 1541` | **Passed** |
| Health check, DB down | request with `DEBUG=False`, unreachable DB | `503 {"status": "unavailable"}` | **Passed** |
| Health check, normal | request against working DB | `200 {"status": "ok"}` | **Passed** |
| Health check under SSL redirect | request with `SECURE_SSL_REDIRECT=True` | `200`, no 301 (exempt path) | **Passed locally** |
| Production fail-fast | S3 media + empty `PRIVATE_AWS_STORAGE_BUCKET_NAME` | `ImproperlyConfigured` raised | **Passed** |
| `check --deploy` | production env | exit 1, 15 `drf_spectacular` warnings | **Pre-existing** (identical on `main`) |
| Private-document access matrix | targeted tests | anonymous 403, owner/other user 403, staff 200, missing 404, traversal 404, `Cache-Control: private, no-store` | **Passed** |
| Legacy public-media rejection | targeted tests | JSON `document_image_id` → 400 and no row; store requires private upload | **Passed** |
| Staff queue / local private URL | targeted test | Queue returns 200 with `/api/v1/trust/admin/verification-documents/...` | **Passed** |
| Deferred deletion | targeted test | Old file survives until `on_commit`, then deleted | **Passed** |
| Cross-site browser probe | real Chromium, `127.0.0.1:3000` frontend → `localhost:8000` API | login 200 → reload profile 200 → forced invalid access cookie → refresh rotated it → profile 200 → logout 200 → all three cookies absent → profile 401 | **Passed** |
| Stale-cookie repair | targeted tests + real browser | `/auth/csrf/` 200, login 200, public catalogue 200, protected profile 401 | **Passed** |
| Playwright e2e suite | `npm run e2e` | Not run; the split-origin probe above covers the session journeys directly | **Not executed** |
| Live R2 / SMTP / SMS / Render / Vercel / Neon | integration | No credentials/access | **Not executed** |

Backend tests were run from `backend`, frontend from `frontend`, against the same PostgreSQL configuration as the app. The temporary browser probe was run after an additive local migration and then removed from the tree; it is not part of the committed source.

**Environment note:** the local PostgreSQL password had to be corrected in the git-ignored `backend/.env.local` before the final runs. It is not written to any tracked file, and the temporary `markethub_review` database is no longer needed by the fixes. No production data was touched.

### 5.2 Regression tests added

These now live in the suite and cover the gaps that allowed C1–C4 and H1–H4:

- **Private documents / trust API:** legacy `document_image_id` rejection; multipart identity and store flows; store document required; staff queue local URL; owner/other-user/anonymous denial; staff download 200; traversal/missing 404; deferred deletion after commit; public serializer fields absent.
- **Auth / cookies / session repair:** cross-site logout cookie attributes; stale access cookie does not block CSRF/products/login; invalid access cookie still permits a cookie refresh and profile recovery; public views stay anonymous while protected views return 401.
- **Health / settings:** `/healthz/` returns 200 with a working DB; exemption from `SECURE_SSL_REDIRECT` is asserted both in settings and through a real request with the redirect enabled.
- **Frontend:** AuthContext probes the profile without a readable hint, restores from HttpOnly cookies, and stays anonymous on 401; axios refreshes without a hint, deduplicates concurrent refreshes, does not refresh after failed credentials, and keeps the bootstrap silent; trust API submits private multipart documents.
- **Browser probe (run, not committed):** real Chromium across `127.0.0.1:3000` and `localhost:8000` — login, reload restore, forced access-token invalidation + refresh, logout cookie deletion, post-logout 401.

The proposed Playwright spec in the original review was executed as a standalone Chromium probe instead of adding a new permanent e2e file; the assertions were stronger (it also forced a refresh with an invalid access token).

---

## 6. External services

| Service | What was verified | What was **not** executed |
| --- | --- | --- |
| Cloudflare R2 — public media | Static settings review and unit construction; public bucket selection, endpoint/region/address-style wiring, no credentials in code. | Live upload, public URL resolution, replace/delete, cache headers, CORS. **Requires credentials — NOT EXECUTED.** |
| Cloudflare R2 — private bucket | `PrivateS3Storage` unit construction: dedicated bucket name, `querystring_auth=True`, 300 s expiry, no custom/public domain, signed URL contains `X-Amz-Expires=300`, public host absent. | Live private upload, signed read, expiry rejection after 300 s, delete, bucket-policy proof that anonymous access is denied, DB consistency on storage failure. **Requires credentials — NOT EXECUTED.** |
| SMTP / email | Settings are env-driven; Render blueprint defaults to the console backend. | Real delivery, bounce handling, verification-email links. **NOT EXECUTED.** |
| SMS / WhatsApp | Settings and provider selection reviewed statically. | Provider delivery, OTP flow. **NOT EXECUTED.** |
| Render | `render.yaml`, `build.sh`, `start.sh`, health path and env list reviewed statically. | Blueprint apply, build, start, health probe behaviour (including H3), restart/rollback. **NOT EXECUTED.** |
| Vercel | Build-time env validation reviewed; local `next build` passed with production-style values. | Actual project build, domain/cookie behaviour, rewrites. **NOT EXECUTED.** |
| Neon/PostgreSQL | Fresh local PostgreSQL 18 migration, reversal, seeds, health failure. | Neon connection string/SSL, connection pooling, cold-start behaviour. **NOT EXECUTED.** |

**No live production service was tested.** Any statement that R2, SMTP, SMS, Render, Vercel or Neon "works" would be unsupported. The private-bucket signing behaviour was verified only by constructing the storage class and inspecting the generated URL; that is not a substitute for an integration test against the real bucket.

---

## 7. Safe migration and cleanup plan for existing documents

Do **not** delete legacy `Image` rows or public objects automatically. Do not run destructive data operations in `start.sh`. The additive local dev migration (`trust.0002`) was applied during verification; the production migration and cleanup below remain **NOT EXECUTED**. Proceed in this order:

1. **Back up first.** Snapshot the database and both storage buckets. Record the current object list with sizes and ETags/checksums. Verify the backup can be restored.
2. **Assume prior exposure.** Any document already written through `document_image` / `selfie_image` was reachable from the public media host. Treat identity documents as compromised to the extent of their prior public availability; involve the Data Protection Officer/legal owner before mass cleanup. Keep evidence for any required notification.
3. **Close the write path.** Deploy the C1 fix (reject legacy IDs, require private uploads) **before** migrating data, so no new public objects are created during the cleanup.
4. **Inventory.** Export rows where `document_image_id IS NOT NULL OR selfie_image_id IS NOT NULL` (and the store equivalents) to an audited CSV/table with row id, user id, storage key, checksum, and timestamps.
5. **Copy to private storage.** For each row, read the bytes from the public storage, run the same validation/re-encode gate as `process_private`, write to the private bucket under `verification/`, and record the mapping. Skip and flag unreadable/corrupt objects; never guess.
6. **Verify copies.** Compare checksums and byte sizes; read back each private object with a signed URL; confirm the owner/other-user/staff access matrix. Require 100% verified before switching references.
7. **Switch references in a transaction.** Set `document_file` / `selfie_file` to the verified private names, then null the legacy FKs (keep the columns during the transition). Do not delete the `Image` rows yet. Record an audit entry per row.
8. **Quarantine, then delete public objects.** Only after the database backup and private copies are verified and the retention/legal decision is recorded, remove the public objects. Prefer a reversible move to a quarantine prefix first; delete after the retention window. Never mass-delete rows automatically.
9. **Code cleanup later.** In a separate, reviewed release, remove the legacy serializer fields/model FKs and drop the columns with a reversible migration once no row references them. Migration `trust.0002` itself is additive and reversible; dropping fields is a separate, later change.
10. **Rollback plan.** Until the public objects are deleted, a rollback can restore the previous references from the inventory. After deletion, rollback requires the backup. Keep both the DB backup and object backup for the agreed retention period.
11. **Monitor.** Add a periodic check for new objects under `listings/` that look like documents, and alert on any write to the legacy fields.
12. **Re-verify.** Staff-only reads, owner denial, other-user denial, traversal, signed-URL expiry, and public-host denial after migration.

---

## 8. Is it safe to merge?

**Safe to commit and open a PR; not yet safe to deploy to production.**

The code-level blockers are closed in the working tree:

- **C1** legacy public upload path removed and covered by a rejection test.
- **C2** cross-site session restore and refresh verified in a real two-origin browser.
- **C3** cross-site logout deletes the auth cookies and `/profile/` returns 401 afterwards.
- **C4** stale access cookie no longer blocks CSRF, refresh or login.
- **H1** private staff download URLs reverse correctly and the staff queue renders locally.
- **H2** old private objects are deleted only after commit.
- **H3** `/healthz/` is exempt from the SSL redirect locally; the Render probe itself is still unverified.
- **H4/M1** store verification requires a private document and public image fields are gone from API output.
- The clean backend suite, frontend tests/build, format and lint pass.

Do **not** deploy to production until:

- The fixes are committed/reviewed through the normal PR path (they are currently uncommitted), and no push is made directly to `main`.
- The §7 migration plan is executed against a verified backup with an audited inventory. Historical public documents must be treated as exposed.
- Live R2 private-bucket tests pass: upload → signed read → expiry → anonymous denial → delete.
- SMTP and SMS/WhatsApp delivery are tested with real credentials.
- A staging Render + Vercel deployment passes the same cross-origin login/reload/refresh/logout and health-check probes against the real domains and buckets.
- `check --deploy` is re-read for the known pre-existing `drf_spectacular` warnings; they are not a branch regression.

---

## 9. Exact remaining steps

**Already done in the working tree:**

1. C1 (private-only uploads, legacy IDs rejected, public serializer fields removed).
2. C2 (unconditional profile bootstrap, one deduplicated refresh on 401, silent bootstrap).
3. C3 (cross-site cookie deletion with matching `SameSite`; Django 6.1 `delete_cookie` compatibility).
4. C4 (invalid ambient access cookie treated as anonymous; CSRF/refresh/login remain reachable).
5. H1–H4 (namespaced private URL, deferred deletion, health exemption, required store document).
6. Regression tests for all of the above, plus a real two-origin Chromium probe.
7. Full local gates: 688 backend tests, 172 frontend tests, production build, Prettier, lint, migration drift, local migration, idempotent seeds.

**Still required before production:**

1. **Commit the fixes** on `deployment/production-readiness` and review them; keep the seven deployment commits unchanged until this review is accepted.
2. **Run live integration tests with real credentials:** R2 public upload/view/delete; R2 private upload → signed read → wait past expiry → 403; anonymous access to the private bucket denied; storage-failure behavior with DB consistency; SMTP delivery; SMS/WhatsApp OTP. Mark each explicitly Passed / Failed / Not executed.
3. **Verify the Render health probe** on staging (does it send `X-Forwarded-Proto`?); the local exemption is already in place.
4. **Execute §7** with a verified backup and an audited inventory; do not delete any row or object automatically.
5. **Deploy to staging first** (Render + Vercel), repeat the cross-origin login/reload/refresh/logout and health-check probes against the real domains and real buckets.
6. **Re-review this report** against the updated branch, then merge through the normal PR path. Do not push to `main` or deploy from this review.
