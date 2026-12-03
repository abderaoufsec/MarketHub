"""HttpOnly cookie plumbing for the JWT session (Phase 7).

The web frontend never sees a token: the access and refresh JWTs live in
HttpOnly cookies. The non-secret ``mh_session`` flag is still set for backward
compatibility, but the frontend no longer depends on it: in the split-origin
deployment it belongs to the API origin and is unreadable from the app, so
session bootstrap probes the profile directly.
"""

from django.conf import settings

ACCESS_COOKIE = "access_token"
REFRESH_COOKIE = "refresh_token"
# Readable by JS on purpose: contains no secret, only "a session probably
# exists". It lets the frontend skip pointless /profile probes for anonymous
# visitors, mirroring the pre-Phase-7 behaviour.
SESSION_HINT_COOKIE = "mh_session"

# The refresh cookie is only ever sent to the auth endpoints that need it.
REFRESH_COOKIE_PATH = "/api/v1/auth"


def _cookie_kwargs(max_age: int) -> dict:
    return {
        "max_age": max_age,
        "httponly": True,
        "secure": settings.AUTH_COOKIE_SECURE,
        "samesite": settings.AUTH_COOKIE_SAMESITE,
    }


def set_auth_cookies(response, access_token, refresh_token) -> None:
    """Attach the JWT pair (HttpOnly) plus the readable session hint."""
    access_lifetime = int(settings.SIMPLE_JWT["ACCESS_TOKEN_LIFETIME"].total_seconds())
    refresh_lifetime = int(settings.SIMPLE_JWT["REFRESH_TOKEN_LIFETIME"].total_seconds())

    response.set_cookie(
        ACCESS_COOKIE, str(access_token), path="/", **_cookie_kwargs(access_lifetime)
    )
    response.set_cookie(
        REFRESH_COOKIE,
        str(refresh_token),
        path=REFRESH_COOKIE_PATH,
        **_cookie_kwargs(refresh_lifetime),
    )
    # The hint is deliberately NOT HttpOnly: the frontend reads it.
    response.set_cookie(
        SESSION_HINT_COOKIE,
        "1",
        max_age=refresh_lifetime,
        httponly=False,
        secure=settings.AUTH_COOKIE_SECURE,
        samesite=settings.AUTH_COOKIE_SAMESITE,
    )


def clear_auth_cookies(response) -> None:
    """Remove every cookie set above.

    Paths must match to delete a cookie, and the ``Secure``/``SameSite``
    attributes must match too: browsers reject a cross-site ``Set-Cookie``
    that is not ``SameSite=None; Secure``, even when it is an expiry. Without
    this, logout returns 200 but the cookies survive in the split-origin
    deployment (Vercel frontend + Render API).
    """
    # Django 6.1's ``delete_cookie`` has no ``secure`` argument; it derives
    # ``Secure`` from ``SameSite=None`` (or a ``__Secure-``/``__Host-`` name).
    # Passing ``secure=`` here raised a TypeError on every logout.
    kwargs = {"samesite": settings.AUTH_COOKIE_SAMESITE}
    response.delete_cookie(ACCESS_COOKIE, path="/", **kwargs)
    response.delete_cookie(REFRESH_COOKIE, path=REFRESH_COOKIE_PATH, **kwargs)
    response.delete_cookie(SESSION_HINT_COOKIE, path="/", **kwargs)
