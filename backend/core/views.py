"""Unversioned infrastructure endpoints (deployment readiness).

Deliberately outside ``/api/v1/``: uptime probes are not part of the public
API contract and must keep working even when the versioned router changes.
"""

from __future__ import annotations

from django.db import DatabaseError, connection
from django.http import JsonResponse
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_GET


@never_cache
@require_GET
def healthz(request):
    """Liveness + database readiness for Render's health check.

    Returns 200 only when a ``SELECT 1`` succeeds. The body is intentionally
    tiny and contains no hostnames, versions or credentials.
    """
    try:
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            cursor.fetchone()
    except DatabaseError:
        return JsonResponse({"status": "unavailable"}, status=503)
    return JsonResponse({"status": "ok"})
