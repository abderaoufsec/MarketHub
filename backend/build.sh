#!/usr/bin/env bash
# Render build step (see DEPLOYMENT.md, section B).
#
# Runs on every deploy, in a fresh checkout. It only *prepares* the app:
# dependencies and the WhiteNoise static tree. Database changes happen in
# start.sh, where a failure is loud and can be retried without a rebuild.
set -o errexit
set -o pipefail
set -o nounset

python -m pip install --upgrade pip
pip install -r requirements.txt

# CompressedManifestStaticFilesStorage: a missing/colliding asset fails HERE,
# during the build, instead of turning into a 500 on the deployed site.
python manage.py collectstatic --noinput
