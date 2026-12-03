"""Storage for files that must never be public (identity documents).

Listing media is content-addressed and served by a CDN; verification
documents are somebody's passport scan and need the opposite treatment:

* locally they live under ``PRIVATE_MEDIA_ROOT``, which ``DEBUG``'s media
  view does not serve (it only exposes ``MEDIA_ROOT``);
* in production they live in a **separate** bucket/prefix with ACLs disabled
  and are read through short-lived signed URLs;
* either way ``url()`` never returns a public URL, so a template or the admin
  cannot render a link that works for an anonymous visitor.

Consequently a misconfigured public media bucket cannot leak a document: the
two storages never share a location.
"""

from __future__ import annotations

import logging

from django.conf import settings
from django.conf import settings as settings_module
from django.core.files.storage import FileSystemStorage
from django.urls import NoReverseMatch, reverse

logger = logging.getLogger(__name__)


def staff_download_url(name: str) -> str:
    """The authenticated endpoint that streams one private object.

    ``core.urls`` includes the API under the ``v1`` namespace (and trust has
    no separate ``app_name``), so the registered name is
    ``v1:private-document``. Keep an un-namespaced fallback for tests or a
    future router change, mirroring ``apps.media.storage``.
    """
    try:
        return reverse("v1:private-document", kwargs={"name": name})
    except NoReverseMatch:  # pragma: no cover - only if the include changes
        return reverse("private-document", kwargs={"name": name})


class PrivateFileSystemStorage(FileSystemStorage):
    """Local private store (development and tests)."""

    def __init__(self, **kwargs):
        kwargs.setdefault("location", settings.PRIVATE_MEDIA_ROOT)
        # No public base URL: downloads always go through the authenticated view.
        kwargs.setdefault("base_url", None)
        super().__init__(**kwargs)

    def url(self, name):
        return staff_download_url(name)


try:  # pragma: no cover - only imported when an S3 private backend is selected
    from storages.backends.s3 import S3Storage
except ImportError:  # pragma: no cover - django-storages is in requirements.txt

    class PrivateS3Storage:  # type: ignore[no-redef]
        def __init__(self, *args, **kwargs):
            raise RuntimeError(
                "PRIVATE_MEDIA_STORAGE_BACKEND selects S3 but django-storages "
                "is not installed. Run: pip install -r requirements.txt"
            )

else:

    class PrivateS3Storage(S3Storage):  # type: ignore[no-redef]
        """S3/R2 store for private objects, always read via signed URLs.

        ``default_acl = None`` keeps Cloudflare R2 happy (ACLs are disabled
        there, and sending a canned ACL is an error) while
        ``querystring_auth`` signs every generated URL for a few minutes.
        The bucket is the dedicated private one: the public media bucket is
        reachable through r2.dev/CDN, so storing documents there would expose
        them no matter how carefully the app signs its own reads.
        """

        default_acl = None
        querystring_auth = True
        querystring_expire = 300
        file_overwrite = False
        custom_domain = None

        def __init__(self, **settings):
            super().__init__(**settings)
            private_bucket = getattr(settings_module, "PRIVATE_AWS_STORAGE_BUCKET_NAME", "")
            if private_bucket:
                self.bucket_name = private_bucket


def private_url(name: str) -> str:
    """A URL usable for a private object (signed URL or staff endpoint)."""
    from django.core.files.storage import storages

    if not name:
        return ""
    try:
        return storages["private"].url(name)
    except Exception:  # a broken bucket must not 500 a page
        logger.warning(
            "Private storage could not generate a URL; using the staff endpoint",
            exc_info=True,
        )
        return staff_download_url(name)


__all__ = [
    "PrivateFileSystemStorage",
    "PrivateS3Storage",
    "private_url",
    "staff_download_url",
]
