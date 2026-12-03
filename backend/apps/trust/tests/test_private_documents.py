"""Private verification documents (deployment readiness).

Identity scans must never share a location with public listing media: the
tests prove the upload lands in the ``private`` storage alias, that the owner
never receives a usable URL, and that only staff can download the file.
"""

import io

import pytest
from django.core.files.storage import storages
from django.core.files.uploadedfile import SimpleUploadedFile
from PIL import Image as PILImage

from apps.trust.models import SellerVerification
from tests.factories import UserFactory

pytestmark = pytest.mark.django_db

VERIFICATION = "/api/v1/trust/verification/"


@pytest.fixture
def private_root(tmp_path, settings):
    """Point the private alias at a temp dir and drop the cached instance."""
    settings.PRIVATE_MEDIA_ROOT = tmp_path
    storages._storages.pop("private", None)
    yield tmp_path
    storages._storages.pop("private", None)


@pytest.fixture
def staff_client(db):
    from rest_framework.test import APIClient

    staff = UserFactory(is_staff=True)
    client = APIClient()
    client.force_authenticate(user=staff)
    return client


def jpeg_upload(name="id-front.jpg"):
    buffer = io.BytesIO()
    PILImage.new("RGB", (320, 240), "white").save(buffer, format="JPEG")
    return SimpleUploadedFile(name, buffer.getvalue(), content_type="image/jpeg")


def phone_verified(user):
    from django.utils import timezone

    user.phone_number = "+213555000222"
    user.phone_verified_at = timezone.now()
    user.save(update_fields=["phone_number", "phone_verified_at"])
    return user


def test_multipart_upload_is_stored_privately(buyer_client, buyer, private_root):
    phone_verified(buyer)

    response = buyer_client.post(
        VERIFICATION,
        {
            "document_upload": jpeg_upload(),
            "document_type": "PASSPORT",
            "document_number": "P123456",
        },
        format="multipart",
    )

    assert response.status_code == 201, response.data
    row = SellerVerification.objects.get(user=buyer, kind="IDENTITY")
    assert row.document_file.name.startswith("verification/")
    assert row.document_image_id is None
    # The bytes exist under the private root, not under MEDIA_ROOT.
    assert next(private_root.rglob("*.jpg")).is_file()
    assert response.data["document_file_url"] == ""


def test_owner_never_receives_a_private_document_url(buyer_client, buyer, private_root):
    phone_verified(buyer)
    buyer_client.post(VERIFICATION, {"document_upload": jpeg_upload()}, format="multipart")

    mine = buyer_client.get(VERIFICATION)

    assert mine.status_code == 200
    assert mine.data[0]["document_file_url"] == ""


def test_only_staff_can_download_the_document(buyer_client, buyer, staff_client, private_root):
    phone_verified(buyer)
    submitted = buyer_client.post(
        VERIFICATION, {"document_upload": jpeg_upload()}, format="multipart"
    )
    assert submitted.status_code == 201, submitted.data
    row = SellerVerification.objects.get(pk=submitted.data["id"])
    url = f"/api/v1/trust/admin/verification-documents/{row.document_file.name}/"

    # The owner is not staff: the document stays private even to them.
    assert buyer_client.get(url).status_code == 403
    # Anonymous callers are refused too.
    from rest_framework.test import APIClient

    assert APIClient().get(url).status_code in (401, 403)

    download = staff_client.get(url)
    assert download.status_code == 200
    assert download["Cache-Control"] == "private, no-store"
    assert b"".join(download.streaming_content)


def test_missing_private_document_is_a_404(staff_client, private_root):
    response = staff_client.get("/api/v1/trust/admin/verification-documents/verification/nope.jpg/")

    assert response.status_code == 404


def test_staff_queue_renders_the_local_private_document_url(
    buyer_client, buyer, staff_client, private_root
):
    """Regression: the storage URL must reverse the ``v1`` namespace.

    ``reverse("trust:private-document")`` raised NoReverseMatch, so opening the
    staff queue against local/private filesystem storage returned 500.
    """
    phone_verified(buyer)
    created = buyer_client.post(
        VERIFICATION, {"document_upload": jpeg_upload()}, format="multipart"
    )
    assert created.status_code == 201, created.data

    response = staff_client.get("/api/v1/trust/admin/verifications/")

    assert response.status_code == 200
    assert response.data[0]["document_file_url"].startswith(
        "/api/v1/trust/admin/verification-documents/verification/"
    )


def test_replacing_a_document_deletes_the_old_file_only_after_commit(
    buyer_client, buyer, private_root, django_capture_on_commit_callbacks
):
    phone_verified(buyer)
    first = buyer_client.post(
        VERIFICATION, {"document_upload": jpeg_upload("first.jpg")}, format="multipart"
    )
    assert first.status_code == 201, first.data
    row = SellerVerification.objects.get(pk=first.data["id"])
    old_name = row.document_file.name

    with django_capture_on_commit_callbacks(execute=False) as callbacks:
        second = buyer_client.post(
            VERIFICATION, {"document_upload": jpeg_upload("second.jpg")}, format="multipart"
        )
    assert second.status_code == 201, second.data

    row.refresh_from_db()
    assert row.document_file.name != old_name
    # Storage writes are not transactional: the old object must still exist
    # until the row update actually commits.
    assert (private_root / old_name).is_file()
    assert callbacks

    for callback in callbacks:
        callback()
    assert not (private_root / old_name).exists()
