#!/usr/bin/env bash
# Render start command (see DEPLOYMENT.md, section B).
#
# Order matters:
#   1. apply migrations (idempotent, non-destructive: no flush, no drop);
#   2. seed the reference data every deployment needs (categories and wilayas/
#      communes are `update_or_create`, so re-running is a no-op);
#   3. exec Gunicorn on Render's $PORT.
#
# Nothing here deletes rows, and a missing seed fixture must not take the API
# down, so seeding is best-effort while migrations are fatal.
set -o errexit
set -o pipefail
set -o nounset

python manage.py migrate --noinput

python manage.py load_categories || echo "load_categories failed; continuing"
python manage.py load_geography || echo "load_geography failed; continuing"

# Free tier: one worker keeps the LocMem throttling/OTP budgets coherent.
# Threads give it concurrency without duplicating that in-process state.
exec gunicorn core.wsgi:application \
  --bind "0.0.0.0:${PORT:-8000}" \
  --workers "${WEB_CONCURRENCY:-1}" \
  --threads "${GUNICORN_THREADS:-4}" \
  --timeout "${GUNICORN_TIMEOUT:-60}" \
  --access-logfile - \
  --error-logfile -
