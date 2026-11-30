"""Authentication: OTP login, PIN login, token refresh, logout, profile.

Both login paths that the React app offers are preserved, but the secrets now
live on the server: OTP codes are hashed single-use rows and PINs are hashed with
Django's password hasher. Lockout after too many PIN misses is enforced here
rather than in localStorage, where a user could simply clear it.
"""

from __future__ import annotations

from django.conf import settings
from django.contrib.auth import get_user_model
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.generics import RetrieveUpdateAPIView
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView
from rest_framework_simplejwt.exceptions import InvalidToken, TokenError
from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken, OutstandingToken
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework_simplejwt.views import TokenRefreshView

from swms.common.exceptions import DomainError
from django.db.models import Q
from rest_framework.permissions import BasePermission

from swms.common.permissions import IsAgencyAdmin
from swms.common.roles import Role
from swms.common.views import WardScopedQuerysetMixin

from .models import OtpCode, ScopeKind
from .serializers import (
    OtpRequestSerializer,
    OtpVerifySerializer,
    PasswordChangeSerializer,
    PasswordLoginSerializer,
    PinChangeSerializer,
    PinLoginSerializer,
    PinSetSerializer,
    ProfileUpdateSerializer,
    UserAdminSerializer,
    UserSerializer,
)

User = get_user_model()


def _client_ip(request) -> str | None:
    forwarded = request.META.get("HTTP_X_FORWARDED_FOR")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.META.get("REMOTE_ADDR")


def _tokens_for(user) -> dict:
    refresh = RefreshToken.for_user(user)
    return {"access": str(refresh.access_token), "refresh": str(refresh)}


def _session_response(user, request) -> Response:
    """Issue tokens and return them alongside the session user."""
    user.last_login = timezone.now()
    user.save(update_fields=["last_login"])
    return Response(
        {
            **_tokens_for(user),
            "user": UserSerializer(user, context={"request": request}).data,
        }
    )


def _operator_for(phone: str):
    """The operator account for a phone number — never created here.

    The mock app signed unknown numbers in as a new 'Field Operator' collector,
    and the server used to do the same. That let anyone with a phone become
    staff, and holding owners who tried the staff login ended up with collector
    accounts. Staff accounts are now made only on the Users page; citizens sign
    in through the citizen portal instead.
    """
    user = User.objects.filter(phone=phone).first()
    if user is None:
        raise DomainError("auth.unknownAccount", code="account_unknown")
    return user



class IsAdminOrSupervisor(BasePermission):
    """User management: administrators, and supervisors for their collectors.

    What each may touch is narrowed by the queryset (a supervisor sees only
    collectors of their area) and by the serializer (the roles and area they
    may hand out).
    """

    message = "Administrator or supervisor access required."

    def has_permission(self, request, view):
        if IsAgencyAdmin().has_permission(request, view):
            return True
        user = request.user
        return bool(user and user.is_authenticated and user.role == Role.SUPERVISOR.value)

class PasswordLoginView(APIView):
    """Sign in with phone + password.

    This is the only path the login screen offers. The OTP and PIN endpoints
    below still work and are left in place, but nothing in the UI calls them.
    """

    permission_classes = [AllowAny]
    throttle_scope = "password"
    serializer_class = PasswordLoginSerializer

    @extend_schema(request=PasswordLoginSerializer, responses={200: None})
    def post(self, request):
        serializer = PasswordLoginSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        phone = serializer.validated_data["phone"]
        password = serializer.validated_data["password"]

        user = User.objects.filter(phone=phone).first()
        if user is None or not user.has_usable_password():
            # Hash the supplied password anyway before failing. Returning early
            # would answer for an unknown number measurably faster than for a
            # wrong password, making this endpoint an enumeration oracle.
            User().set_password(password)
            raise DomainError("auth.wrongPassword", code="wrong_password")
        if not user.check_password(password):
            raise DomainError("auth.wrongPassword", code="wrong_password")
        # Checked only after the password matches, so a disabled account cannot
        # be told apart from an active one without knowing the password.
        if not user.is_active:
            raise DomainError("auth.accountDisabled", code="account_disabled")
        return _session_response(user, request)


class PasswordChangeView(APIView):
    """Change the signed-in operator's password, from the Profile page."""

    permission_classes = [IsAuthenticated]
    serializer_class = PasswordChangeSerializer

    @extend_schema(request=PasswordChangeSerializer, responses=OpenApiTypes.OBJECT)
    def put(self, request):
        user = request.user
        serializer = PasswordChangeSerializer(data=request.data, context={"user": user})
        serializer.is_valid(raise_exception=True)

        # Knowing the current password is what makes this a change rather than a
        # takeover of an unattended, already-signed-in session.
        if not user.check_password(serializer.validated_data["currentPassword"]):
            raise DomainError("profile.wrongCurrentPassword", code="wrong_password")

        user.set_password(serializer.validated_data["password"])
        user.save(update_fields=["password", "updated_at"])

        # A password change should end sessions on every other device, which JWTs
        # do not do on their own — an already-issued token stays valid until it
        # expires. Blacklisting every outstanding refresh token closes them, and
        # a fresh pair is handed back so the tab doing the change stays signed in.
        for token in OutstandingToken.objects.filter(user=user):
            BlacklistedToken.objects.get_or_create(token=token)
        return Response({"ok": True, **_tokens_for(user)})


class OtpRequestView(APIView):
    """Issue a login code for a phone number."""

    permission_classes = [AllowAny]
    throttle_scope = "otp"
    serializer_class = OtpRequestSerializer

    @extend_schema(request=OtpRequestSerializer, responses={200: None})
    def post(self, request):
        serializer = OtpRequestSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        phone = serializer.validated_data["phone"]

        user = User.objects.filter(phone=phone, is_active=True).first()
        _row, code = OtpCode.issue(phone, ip=_client_ip(request))

        # `hasPin` and `pinLocked` ride along so the login screen can choose
        # between the PIN fast path and SMS without a second round trip.
        payload = {
            "phone": phone,
            "known": user is not None,
            "hasPin": bool(user and user.has_pin),
            "pinLocked": bool(user and user.pin_locked),
            "ttl": settings.OTP_TTL_SECONDS,
        }
        if settings.OTP_EXPOSE_CODE:
            # Dev/demo only — gated on DEBUG in settings. In production the code
            # goes out by SMS and never appears in an API response, and neither
            # does the operator's identity: that would let anyone put in a phone
            # number and learn whose it is.
            payload["devCode"] = code
            if user is not None:
                payload["operator"] = {"name": user.name, "role": user.role_label}
        return Response(payload)


class OtpVerifyView(APIView):
    """Exchange a valid code for a JWT pair."""

    permission_classes = [AllowAny]
    throttle_scope = "otp"
    serializer_class = OtpVerifySerializer

    @extend_schema(request=OtpVerifySerializer, responses={200: None})
    def post(self, request):
        serializer = OtpVerifySerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        phone = serializer.validated_data["phone"]

        user = _operator_for(phone)
        if not user.is_active:
            raise DomainError("This account is disabled.", code="account_disabled")
        # A successful OTP clears any PIN lockout, matching the frontend's
        # "OTP is the recovery path" behaviour.
        user.reset_pin_attempts()
        return _session_response(user, request)


class PinStatusView(APIView):
    """Does this phone have a PIN, and is it currently locked out?"""

    permission_classes = [AllowAny]

    @extend_schema(responses=OpenApiTypes.OBJECT)
    def get(self, request):
        from .phone import normalize_phone

        phone = normalize_phone(request.query_params.get("phone"))
        user = User.objects.filter(phone=phone).first() if phone else None
        if user is None:
            return Response(
                {"phone": phone, "known": False, "hasPin": False, "locked": False, "attemptsLeft": settings.PIN_MAX_ATTEMPTS}
            )
        return Response(
            {
                "phone": phone,
                "known": True,
                "hasPin": user.has_pin,
                "locked": user.pin_locked,
                "lockedUntil": user.pin_locked_until,
                "attemptsLeft": max(settings.PIN_MAX_ATTEMPTS - user.pin_attempts, 0),
            }
        )


class PinLoginView(APIView):
    """Sign in with phone + PIN."""

    permission_classes = [AllowAny]
    throttle_scope = "pin"
    serializer_class = PinLoginSerializer

    @extend_schema(request=PinLoginSerializer, responses={200: None})
    def post(self, request):
        serializer = PinLoginSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        phone = serializer.validated_data["phone"]

        user = User.objects.filter(phone=phone, is_active=True).first()
        # Same response whether the account is unknown or the PIN is wrong, so
        # this endpoint cannot be used to enumerate registered numbers.
        if user is None or not user.has_pin:
            raise DomainError("auth.wrongPin", code="wrong_pin")
        if user.pin_locked:
            raise DomainError("auth.pinLocked", code="pin_locked")
        if not user.check_pin(serializer.validated_data["pin"]):
            if user.pin_locked:
                raise DomainError("auth.pinLocked", code="pin_locked")
            raise DomainError("auth.wrongPin", code="wrong_pin")
        return _session_response(user, request)


class PinManageView(APIView):
    """Set, change or remove the signed-in user's PIN."""

    permission_classes = [IsAuthenticated]

    @extend_schema(request=PinSetSerializer, responses=OpenApiTypes.OBJECT)
    def post(self, request):
        serializer = PinSetSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        user = request.user
        user.set_pin(serializer.validated_data["pin"])
        user.save(
            update_fields=["pin_hash", "pin_set_at", "pin_attempts", "pin_locked_until", "updated_at"]
        )
        return Response({"hasPin": True})

    @extend_schema(request=PinChangeSerializer, responses=OpenApiTypes.OBJECT)
    def put(self, request):
        serializer = PinChangeSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        user = request.user
        if not user.has_pin:
            raise DomainError("auth.noPin", code="no_pin")
        if not user.check_pin(serializer.validated_data["currentPin"]):
            raise DomainError("auth.wrongPin", code="wrong_pin")
        user.set_pin(serializer.validated_data["pin"])
        user.save(
            update_fields=["pin_hash", "pin_set_at", "pin_attempts", "pin_locked_until", "updated_at"]
        )
        return Response({"hasPin": True})

    @extend_schema(responses=OpenApiTypes.OBJECT)
    def delete(self, request):
        user = request.user
        user.clear_pin()
        user.save(
            update_fields=["pin_hash", "pin_set_at", "pin_attempts", "pin_locked_until", "updated_at"]
        )
        return Response({"hasPin": False}, status=status.HTTP_200_OK)


class RefreshView(TokenRefreshView):
    """Rotate a refresh token.

    SimpleJWT handles rotation and blacklisting; this subclass only normalises
    the failure body to the app's `{detail, code, fields}` envelope so the
    frontend's interceptor has one shape to branch on.
    """

    permission_classes = [AllowAny]

    def post(self, request, *args, **kwargs):
        try:
            return super().post(request, *args, **kwargs)
        except (TokenError, InvalidToken):
            return Response(
                {"detail": "Session expired.", "code": "token_invalid", "fields": {}},
                status=status.HTTP_401_UNAUTHORIZED,
            )


class LogoutView(APIView):
    """Revoke a refresh token."""

    permission_classes = [IsAuthenticated]

    @extend_schema(request=OpenApiTypes.OBJECT, responses=OpenApiTypes.OBJECT)
    def post(self, request):
        raw = request.data.get("refresh")
        if raw:
            try:
                RefreshToken(raw).blacklist()
            except TokenError:
                pass  # Already expired or revoked — nothing left to do.
        return Response({"ok": True})


class MeView(RetrieveUpdateAPIView):
    """Read or edit the signed-in operator's own profile."""

    permission_classes = [IsAuthenticated]
    serializer_class = UserSerializer

    def get_object(self):
        return self.request.user

    def get_serializer_class(self):
        if self.request.method in ("PATCH", "PUT"):
            return ProfileUpdateSerializer
        return UserSerializer

    def update(self, request, *args, **kwargs):
        serializer = ProfileUpdateSerializer(
            request.user, data=request.data, partial=True, context={"request": request}
        )
        serializer.is_valid(raise_exception=True)
        serializer.save()
        return Response(UserSerializer(request.user, context={"request": request}).data)


class DemoOperatorsView(APIView):
    """The account list the login screen offers as demo shortcuts.

    Only served while DEBUG is on — it would be an account-enumeration endpoint
    in production.
    """

    permission_classes = [AllowAny]

    @extend_schema(responses=OpenApiTypes.OBJECT)
    def get(self, request):
        if not settings.DEBUG:
            return Response([])
        # Superusers are excluded: the /admin account signs in with a password,
        # has no PIN, and is not one of the four operator personas being demoed.
        rows = (
            User.objects.filter(is_active=True, is_superuser=False)
            .prefetch_related("scope_wards")
            .order_by("role", "name")[:12]
        )
        return Response(
            [
                {
                    "phone": user.phone,
                    "name": user.name,
                    "role": user.role_label,
                    "scope": user.scope_label,
                }
                for user in rows
            ]
        )


class UserViewSet(WardScopedQuerysetMixin, viewsets.ModelViewSet):
    """Operator accounts — the Users page.

    Unlike every other endpoint in this project, **reading is restricted too**.
    `SwmsModelViewSet` opens reads to anyone signed in, which is right for
    households and routes and wrong here: this list is every operator's phone
    number, national ID, blood group and next of kin. A collector has no reason
    to enumerate it, so the permission covers GET as well as POST.

    There is deliberately no delete. Visits, payments, complaints and surveys all
    point at the user who recorded them with `on_delete=SET_NULL`, so removing an
    account would quietly strip the name off work that was actually done. An
    account that should stop being usable is deactivated, which the login view
    already refuses — and the row, with its history, stays.
    """

    serializer_class = UserAdminSerializer
    permission_classes = [IsAdminOrSupervisor]
    # No `destroy`: see above. Django REST maps the rest of the verbs as usual.
    http_method_names = ["get", "post", "patch", "head", "options"]
    filterset_fields = ["role", "is_active", "agency"]
    search_fields = ["name", "phone", "email", "nid"]
    ordering_fields = ["name", "role", "last_login"]
    #: Not ward-scoped: an administrator managing accounts needs to see the
    #: accounts, including the ones scoped to wards they do not work in.
    ward_scope_field = None
    #: Agency-scoped, though. A contractor's administrator manages their own
    #: staff; KCC's own admins have no agency and so are not narrowed at all.
    agency_scope_field = "agency_id"

    def get_queryset(self):
        queryset = self.scope_queryset(
            User.objects.prefetch_related("scope_wards").select_related("agency", "collector")
        )
        me = self.request.user
        if not (me.is_superuser or me.role == Role.SUPER_ADMIN.value):
            # City Viewer accounts are the super admin's to see and manage.
            queryset = queryset.exclude(role=Role.KCC_VIEWER.value)
        if not me.is_superuser and me.role == Role.SUPERVISOR.value:
            # A supervisor manages the collectors of their own area, and sees
            # nobody else's phone number, NID or next of kin.
            mine = Q(role__in=[Role.COLLECTOR.value, Role.BILL_COLLECTOR.value, Role.DATA_ENTRY.value])
            wards = me.visible_ward_ids()
            if wards is not None:
                mine &= Q(scope_wards__in=wards)
            queryset = queryset.filter(mine | Q(pk=me.pk)).distinct()
        return queryset

    def get_serializer_context(self):
        context = super().get_serializer_context()
        context["user"] = self.request.user
        return context

    @action(detail=True, methods=["post"])
    def deactivate(self, request, pk=None):
        """Stop this account signing in, keeping everything it has recorded."""
        user = self.get_object()
        if user.pk == request.user.pk:
            # The button is hidden for your own row, but the endpoint is reachable
            # without it, and an administrator who disables themselves has nobody
            # left to put it back.
            raise DomainError(
                "You cannot deactivate your own account.", code="self_deactivate"
            )
        user.is_active = False
        user.save(update_fields=["is_active"])
        return Response(self.get_serializer(user).data)

    @action(detail=True, methods=["post"])
    def activate(self, request, pk=None):
        user = self.get_object()
        user.is_active = True
        user.save(update_fields=["is_active"])
        return Response(self.get_serializer(user).data)
