"""JWT authentication, plus the one role confined to a short list of endpoints.

A Data Entry Operator registers holdings, households and surveys and does
nothing else. Most endpoints are open to every signed-in user for reading and
narrow the rows by ward, which would hand this role the routes, visits, bills
and complaints of its wards. Rather than teach every view about one role, the
role is stopped here, once, before any view runs: an endpoint not on the list
below answers 403 to it.
"""

from __future__ import annotations

from rest_framework.exceptions import PermissionDenied
from rest_framework_simplejwt.authentication import JWTAuthentication

from swms.common.roles import Role

#: Any method: the role's own work.
DATA_ENTRY_PATHS = ("/api/auth/", "/api/holdings/", "/api/households/", "/api/surveys/")
#: Reading only: the reference lists the forms are filled from.
DATA_ENTRY_READ_PATHS = (
    "/api/catalog/", "/api/survey-forms/", "/api/agencies/", "/api/cities/", "/api/zones/",
    "/api/wards/", "/api/blocks/", "/api/roads/", "/api/tiers/", "/api/city-types/",
    "/api/agency-types/",
)
#: Inside the allowed lists, still not theirs: route planning and bulk upload.
DATA_ENTRY_BLOCKED = ("/api/holdings/unplanned/", "/api/holdings/import")

SAFE = {"GET", "HEAD", "OPTIONS"}


def data_entry_may(method: str, path: str) -> bool:
    if path.startswith(DATA_ENTRY_BLOCKED):
        return False
    if path.startswith(DATA_ENTRY_PATHS):
        return True
    return method in SAFE and path.startswith(DATA_ENTRY_READ_PATHS)


class SwmsJWTAuthentication(JWTAuthentication):
    def authenticate(self, request):
        result = super().authenticate(request)
        if result is None:
            return None
        user = result[0]
        if (
            getattr(user, "role", None) == Role.DATA_ENTRY.value
            and not user.is_superuser
            and not data_entry_may(request.method, request.path)
        ):
            raise PermissionDenied("A Data Entry Operator can only work on holdings and surveys.")
        return result
