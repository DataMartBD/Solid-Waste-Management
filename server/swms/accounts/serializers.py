"""Auth and profile serializers.

`UserSerializer` emits exactly the session shape the React app already stores:
`{ phone, name, role, scope, email, altPhone, nid, bloodGroup, emergencyContact,
loginAt }` — plus a few additions the mock could not provide (`roleKey`,
`hasPin`, `collector`, `home`).
"""

from __future__ import annotations

from django.conf import settings
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from rest_framework import serializers
from rest_framework.validators import UniqueValidator

from swms.agencies.models import Agency
from swms.catalog.models import City, Ward
from swms.common.roles import ROLE_HOME, Role
from swms.common.scoping import caller, guard_agency

from .models import OtpCode, ScopeKind, User
from .phone import is_valid_phone, normalize_phone
from .validators import validate_pin


class PhoneField(serializers.CharField):
    """Accepts any of `+8801711-000042`, `8801711000042`, `01711000042`."""

    def to_internal_value(self, data):
        value = normalize_phone(super().to_internal_value(data))
        if not is_valid_phone(value):
            raise serializers.ValidationError("Enter a valid Bangladeshi mobile number.")
        return value


class UserSerializer(serializers.ModelSerializer):
    """The signed-in operator, as the SPA's AuthContext expects it."""

    role = serializers.CharField(source="role_label", read_only=True)
    roleKey = serializers.CharField(source="role", read_only=True)
    scope = serializers.CharField(source="scope_label", read_only=True)
    scopeKind = serializers.CharField(source="scope_kind", read_only=True)
    scopeWards = serializers.SlugRelatedField(
        source="scope_wards", slug_field="id", many=True, read_only=True
    )
    altPhone = serializers.CharField(source="alt_phone", required=False, allow_blank=True)
    bloodGroup = serializers.CharField(source="blood_group", required=False, allow_blank=True)
    emergencyContact = serializers.CharField(
        source="emergency_contact", required=False, allow_blank=True
    )
    loginAt = serializers.DateTimeField(source="last_login", read_only=True)
    hasPin = serializers.BooleanField(source="has_pin", read_only=True)
    collector = serializers.CharField(source="collector_id", read_only=True)
    #: Which contractor this account belongs to, or null for KCC's own staff.
    #: Now that agency is an access boundary the session has to carry it: a page
    #: that asks the operator which agency a new building belongs to should not
    #: ask somebody who has no choice in the matter.
    agency = serializers.CharField(source="agency_id", read_only=True, default=None)
    #: The one city a city-scoped account may see, or null for every city.
    city = serializers.CharField(source="city_id", read_only=True, default=None)
    #: Names for the Profile page, so an operator can read where they work.
    agencyName = serializers.CharField(source="agency.name", read_only=True, default=None)
    agencyNameBn = serializers.CharField(source="agency.name_bn", read_only=True, default=None)
    cityName = serializers.SerializerMethodField()
    cityNameBn = serializers.SerializerMethodField()
    #: The wards a zone-scoped account covers; ward-scoped ones use `scopeWards`.
    zoneWards = serializers.SerializerMethodField()
    home = serializers.SerializerMethodField()
    readOnly = serializers.BooleanField(source="is_read_only", read_only=True)
    avatarUrl = serializers.SerializerMethodField()

    class Meta:
        model = User
        fields = [
            "id",
            "phone",
            "name",
            "role",
            "roleKey",
            "scope",
            "scopeKind",
            "scopeWards",
            "email",
            "altPhone",
            "nid",
            "bloodGroup",
            "emergencyContact",
            "loginAt",
            "hasPin",
            "collector",
            "agency",
            "agencyName",
            "agencyNameBn",
            "city",
            "cityName",
            "cityNameBn",
            "zoneWards",
            "home",
            "readOnly",
            "avatarUrl",
        ]
        read_only_fields = ["id", "phone"]

    def _work_city(self, obj):
        """The account's city, or the city its wards or zone lie in."""
        if obj.city_id:
            return obj.city
        if obj.scope_kind == ScopeKind.ZONE and obj.scope_zone:
            return City.objects.filter(zones__id=obj.scope_zone).first()
        if obj.scope_kind == ScopeKind.WARD:
            return City.objects.filter(zones__wards__in=obj.scope_wards.all()).first()
        return None

    def get_cityName(self, obj) -> str | None:
        city = self._work_city(obj)
        return city.name if city else None

    def get_cityNameBn(self, obj) -> str | None:
        city = self._work_city(obj)
        return (city.name_bn or None) if city else None

    def get_zoneWards(self, obj) -> list[str]:
        if obj.scope_kind != ScopeKind.ZONE or not obj.scope_zone:
            return []
        return list(Ward.objects.filter(zone=obj.scope_zone).values_list("id", flat=True))

    def get_home(self, obj) -> str:
        return ROLE_HOME.get(Role(obj.role), "/app/dashboard")

    def get_avatarUrl(self, obj) -> str | None:
        if not obj.avatar:
            return None
        request = self.context.get("request")
        url = obj.avatar.url
        return request.build_absolute_uri(url) if request else url


class ProfileUpdateSerializer(serializers.ModelSerializer):
    """The Profile page may edit contact details — never role or scope."""

    altPhone = serializers.CharField(source="alt_phone", required=False, allow_blank=True)
    bloodGroup = serializers.CharField(source="blood_group", required=False, allow_blank=True)
    emergencyContact = serializers.CharField(
        source="emergency_contact", required=False, allow_blank=True
    )

    class Meta:
        model = User
        fields = ["name", "email", "altPhone", "nid", "bloodGroup", "emergencyContact", "avatar"]
        extra_kwargs = {"name": {"required": False}}


# --------------------------------------------------------------------------- #
# Password
# --------------------------------------------------------------------------- #


class PasswordLoginSerializer(serializers.Serializer):
    """Phone + password — the only sign-in path the login screen offers."""

    phone = PhoneField()
    # `trim_whitespace=False`: a trailing space is part of the password, and
    # silently stripping it would reject a password that was set with one.
    password = serializers.CharField(
        trim_whitespace=False, style={"input_type": "password"}, write_only=True
    )


class PasswordChangeSerializer(serializers.Serializer):
    """Change the signed-in user's own password."""

    currentPassword = serializers.CharField(trim_whitespace=False, write_only=True)
    password = serializers.CharField(trim_whitespace=False, write_only=True)

    def validate_password(self, value):
        # Runs the AUTH_PASSWORD_VALIDATORS already configured in settings —
        # minimum length, too-common, and all-numeric. Passing `user` lets the
        # similarity validator reject a password that echoes the name or phone.
        try:
            validate_password(value, user=self.context.get("user"))
        except DjangoValidationError as exc:
            raise serializers.ValidationError(list(exc.messages)) from exc
        return value

    def validate(self, attrs):
        if attrs["currentPassword"] == attrs["password"]:
            raise serializers.ValidationError({"password": "profile.passwordUnchanged"})
        return attrs


# --------------------------------------------------------------------------- #
# OTP
# --------------------------------------------------------------------------- #


class OtpRequestSerializer(serializers.Serializer):
    phone = PhoneField()


class OtpVerifySerializer(serializers.Serializer):
    phone = PhoneField()
    code = serializers.RegexField(r"^\d{4}$")

    def validate(self, attrs):
        row = OtpCode.latest_for(attrs["phone"])
        if row is None:
            raise serializers.ValidationError({"code": "auth.otpExpired"})
        if not row.is_usable:
            raise serializers.ValidationError({"code": "auth.otpExpired"})
        if not row.verify(attrs["code"]):
            raise serializers.ValidationError({"code": "auth.wrongOtp"})
        attrs["otp"] = row
        return attrs


# --------------------------------------------------------------------------- #
# PIN
# --------------------------------------------------------------------------- #


class PinField(serializers.CharField):
    def to_internal_value(self, data):
        value = super().to_internal_value(data)
        error = validate_pin(value)
        if error:
            raise serializers.ValidationError(f"auth.{error}")
        return value


class PinLoginSerializer(serializers.Serializer):
    phone = PhoneField()
    # Not PinField: a login attempt must not leak *why* a PIN is unacceptable.
    pin = serializers.RegexField(rf"^\d{{{settings.PIN_LENGTH}}}$")


class PinSetSerializer(serializers.Serializer):
    pin = PinField()


class PinChangeSerializer(serializers.Serializer):
    currentPin = serializers.CharField()
    pin = PinField()

    def validate(self, attrs):
        if attrs["currentPin"] == attrs["pin"]:
            raise serializers.ValidationError({"pin": "auth.pinUnchanged"})
        return attrs


# --------------------------------------------------------------------------- #
# User administration
# --------------------------------------------------------------------------- #


class UserAdminSerializer(serializers.ModelSerializer):
    """Creating and editing operators, from the Users page.

    Separate from `UserSerializer` on purpose. That one is the *session* shape —
    the signed-in user reading themselves, with phone, role and scope read-only
    because nobody may promote themselves. This one is an administrator acting
    on somebody else, so those are exactly the fields it must be able to write.

    What it still refuses is in `validate`: an admin may not edit their own role,
    scope or active flag. Not because it is dangerous in itself, but because the
    account doing it is the one that would have to undo it — a city with one
    agency admin who demotes themselves has nobody left who can put it back.
    """

    role = serializers.ChoiceField(choices=Role.choices)
    roleLabel = serializers.CharField(source="role_label", read_only=True)
    #: Declaring the field explicitly replaces the one ModelSerializer would have
    #: built, and takes its uniqueness check with it — leaving the clash to
    #: surface as a database IntegrityError, which the form cannot attach to a
    #: field. The validator is put back by hand, against the *normalised* number
    #: so `+8801911…` and `01911…` collide as they should.
    phone = PhoneField(validators=[UniqueValidator(queryset=User.objects.all())])
    scopeKind = serializers.ChoiceField(
        source="scope_kind", choices=ScopeKind.choices, required=False
    )
    scopeZone = serializers.CharField(
        source="scope_zone", required=False, allow_blank=True, max_length=8
    )
    scopeWards = serializers.PrimaryKeyRelatedField(
        source="scope_wards", queryset=Ward.objects.all(), many=True, required=False
    )
    scope = serializers.CharField(source="scope_label", read_only=True)
    altPhone = serializers.CharField(source="alt_phone", required=False, allow_blank=True)
    bloodGroup = serializers.CharField(source="blood_group", required=False, allow_blank=True)
    emergencyContact = serializers.CharField(
        source="emergency_contact", required=False, allow_blank=True
    )
    isActive = serializers.BooleanField(source="is_active", required=False)
    #: Write-only, and required only on create: phone + password is the only way
    #: the sign-in screen offers, so an account made without one could not be
    #: used. On edit it is a reset — absent means "leave the password alone".
    password = serializers.CharField(
        write_only=True, required=False, trim_whitespace=False, style={"input_type": "password"}
    )
    hasPin = serializers.BooleanField(source="has_pin", read_only=True)
    lastLogin = serializers.DateTimeField(source="last_login", read_only=True)

    class Meta:
        model = User
        fields = [
            "id", "phone", "name", "role", "roleLabel",
            "scopeKind", "scopeZone", "scopeWards", "scope",
            "agency", "collector", "city",
            "email", "altPhone", "nid", "bloodGroup", "emergencyContact",
            "isActive", "password", "hasPin", "lastLogin",
        ]
        read_only_fields = ["id"]

    def validate_password(self, value):
        # The same validators the Profile page's change-password already runs —
        # an account created here must not be weaker than one whose owner
        # changed their own password.
        try:
            validate_password(value)
        except DjangoValidationError as exc:
            raise serializers.ValidationError(list(exc.messages)) from exc
        return value

    def validate_agency(self, agency):
        """An agency-bound admin may only place users in their own agency."""
        guard_agency(self, agency.id if agency else None)
        return agency

    def validate(self, attrs):
        attrs = super().validate(attrs)
        me = caller(self)
        self._check_city_viewer(attrs, me)
        self._check_agency_admin_reach(attrs, me)
        self._check_agency_boundary(attrs, me)
        self._check_area_within_agency(attrs)

        if self.instance is None and not attrs.get("password"):
            raise serializers.ValidationError(
                {"password": "A password is required — it is how this account signs in."}
            )

        # Editing yourself: contact details yes, your own authority no.
        if me is not None and self.instance is not None and self.instance.pk == me.pk:
            locked = {
                "role": "role", "scope_kind": "scopeKind", "scope_zone": "scopeZone",
                "scope_wards": "scopeWards", "is_active": "isActive", "agency": "agency",
                "city": "city",
            }
            for field, key in locked.items():
                if field not in attrs:
                    continue
                current = getattr(self.instance, field)
                given = attrs[field]
                if field == "scope_wards":
                    if {w.pk for w in given} == {w.pk for w in current.all()}:
                        continue
                elif given == current:
                    continue
                raise serializers.ValidationError(
                    {key: "You cannot change your own access. Ask another administrator."}
                )

        # A ward scope with no wards is not a narrow scope, it is an empty one:
        # `visible_ward_ids` returns [] and the user sees nothing anywhere, with
        # nothing on screen to say why.
        #
        # Only checked when the scope is actually being set. Re-validating what
        # is already stored would make an account that somehow has an empty ward
        # scope impossible to edit at all — including impossible to *fix*, since
        # renaming the person would fail on a field the form never sent.
        touching_scope = (
            self.instance is None
            or "scope_kind" in attrs or "scope_wards" in attrs or "scope_zone" in attrs
        )
        if not touching_scope:
            return attrs

        kind = attrs.get("scope_kind", getattr(self.instance, "scope_kind", None))
        if kind == ScopeKind.WARD:
            wards = attrs.get("scope_wards")
            if wards is None and self.instance is not None:
                wards = list(self.instance.scope_wards.all())
            if not wards:
                raise serializers.ValidationError(
                    {"scopeWards": "Choose at least one ward, or pick a wider scope."}
                )
        if kind == ScopeKind.ZONE and not (
            attrs.get("scope_zone", getattr(self.instance, "scope_zone", ""))
        ):
            raise serializers.ValidationError({"scopeZone": "Choose a zone."})
        return attrs

    def _check_city_viewer(self, attrs, me):
        """City Viewer accounts are the super admin's alone, and city-wide.

        Only a super admin creates, sees or edits one. Its area is a city: the
        one the super admin names (then it sees that city only), or none (the
        whole system). It belongs to no agency.
        """
        inst = self.instance
        role = attrs.get("role", getattr(inst, "role", None))
        involved = role == Role.KCC_VIEWER.value or getattr(inst, "role", None) == Role.KCC_VIEWER.value
        if not involved:
            return
        is_super = me is None or me.is_superuser or me.role == Role.SUPER_ADMIN.value
        if not is_super:
            raise serializers.ValidationError(
                {"role": "Only a super administrator can manage City Viewer accounts."}
            )
        if role == Role.KCC_VIEWER.value:
            if attrs.get("agency") or (inst is not None and "agency" not in attrs and inst.agency_id):
                raise serializers.ValidationError({"agency": "A City Viewer belongs to no agency."})
            attrs["scope_kind"] = ScopeKind.CITY
            attrs["scope_zone"] = ""
            attrs["scope_wards"] = []

    #: All an agency admin may create or manage: their own field staff.
    AGENCY_ADMIN_MANAGES = {
        Role.COLLECTOR.value, Role.BILL_COLLECTOR.value, Role.SUPERVISOR.value, Role.DATA_ENTRY.value,
    }
    #: A supervisor: waste and bill collectors and data entry operators only.
    SUPERVISOR_MANAGES = {Role.COLLECTOR.value, Role.BILL_COLLECTOR.value, Role.DATA_ENTRY.value}

    def _check_agency_admin_reach(self, attrs, me):
        """An agency admin manages collectors and supervisors; a supervisor,
        collectors of their own area. Nothing else.

        The other roles are the corporation's to hand out. Their own row
        (contact details) is still theirs to edit; its role is locked separately.
        """
        if me is None or me.is_superuser:
            return
        if me.role == Role.AGENCY_ADMIN.value:
            manages = self.AGENCY_ADMIN_MANAGES
            message = {"role": "An agency admin can only add or change waste collectors, bill collectors, data entry operators and supervisors."}
        elif me.role == Role.SUPERVISOR.value:
            manages = self.SUPERVISOR_MANAGES
            message = {"role": "A supervisor can only add or change waste collectors, bill collectors and data entry operators."}
        else:
            return
        inst = self.instance
        if inst is not None and inst.pk == me.pk:
            return
        if inst is not None and inst.role not in manages:
            raise serializers.ValidationError(message)
        role = attrs.get("role", getattr(inst, "role", None))
        if role not in manages:
            raise serializers.ValidationError(message)
        if me.role == Role.SUPERVISOR.value:
            self._check_within_supervisor_area(attrs, me)

    def _check_within_supervisor_area(self, attrs, me):
        """A supervisor's collector works inside the supervisor's own area."""
        allowed = me.visible_ward_ids()
        if allowed is None:
            return
        allowed = set(allowed)
        inst = self.instance
        kind = attrs.get("scope_kind", getattr(inst, "scope_kind", None))
        if kind == ScopeKind.WARD:
            wards = attrs.get("scope_wards")
            if wards is None:
                wards = list(inst.scope_wards.all()) if inst is not None else []
            outside = sorted(w.pk for w in wards if w.pk not in allowed)
            if outside:
                raise serializers.ValidationError(
                    {"scopeWards": f"Outside your area: {', '.join(outside)}"}
                )
        elif kind == ScopeKind.ZONE:
            zone = attrs.get("scope_zone", getattr(inst, "scope_zone", ""))
            ids = set(Ward.objects.filter(zone_id=zone).values_list("id", flat=True))
            if not ids or not ids <= allowed:
                raise serializers.ValidationError({"scopeZone": "This zone is outside your area."})
        else:
            raise serializers.ValidationError(
                {"scopeKind": "Give the collector wards (or a zone) inside your area."}
            )

    def _check_area_within_agency(self, attrs):
        """An agency user's area must lie in the cities their agency works in.

        Otherwise the account can see its agency's rows but may write none of
        them: an agency in a pourashova with an admin scoped to KCC is refused
        every ward it actually works — "outside your assigned area" on the very
        first collector it adds. Checked only when the agency or the area is
        being set, so renaming an older account is not blocked by this.
        """
        from swms.catalog.models import Ward, Zone

        inst = self.instance
        fields = {"agency", "role", "scope_kind", "scope_zone", "scope_wards", "city"}
        if inst is not None and not fields & attrs.keys():
            return
        role = attrs.get("role", getattr(inst, "role", None))
        agency = attrs.get("agency", getattr(inst, "agency", None))
        if agency is None or role == Role.SUPER_ADMIN:
            return
        cities = {c.id for c in agency.cities.all()} or ({agency.city_id} if agency.city_id else set())
        if not cities:
            return  # an agency with no city on record yet: nothing to hold it to

        names = ", ".join(sorted(cities))
        kind = attrs.get("scope_kind", getattr(inst, "scope_kind", None))
        if kind == ScopeKind.CITY:
            city = attrs.get("city", getattr(inst, "city", None))
            if city is not None and city.id not in cities:
                raise serializers.ValidationError(
                    {"city": f"{agency.name} does not work in {city.name}; choose {names}, or the Agency scope."}
                )
        elif kind == ScopeKind.ZONE:
            zone_id = attrs.get("scope_zone", getattr(inst, "scope_zone", ""))
            zone = Zone.objects.filter(pk=zone_id).first() if zone_id else None
            if zone is not None and zone.city_id not in cities:
                raise serializers.ValidationError(
                    {"scopeZone": f"This zone is outside {agency.name}'s area ({names})."}
                )
        elif kind == ScopeKind.WARD:
            wards = attrs.get("scope_wards")
            if wards is None:
                wards = list(inst.scope_wards.all()) if inst is not None else []
            ids = [w.pk for w in wards]
            foreign = sorted(
                Ward.objects.filter(pk__in=ids).exclude(zone__city_id__in=cities).values_list("id", flat=True)
            )
            if foreign:
                raise serializers.ValidationError(
                    {"scopeWards": f"Outside {agency.name}'s area ({names}): {', '.join(foreign)}"}
                )

    def _check_agency_boundary(self, attrs, me):
        """Keep the agency boundary from being escaped through this form.

        Three rules, and the order matters.

        **Only a super admin may grant the unconfined role.** Checked first, so
        an agency admin attempting it is told that — rather than being told
        something about an agency they never filled in, which is what happened
        when the defaulting below ran ahead of this.

        **A super admin has no agency and an agency admin must have one.** The
        column is what confines a tenant: blank, `visible_agency_id()` answers
        the same as it does for a super admin, and the role becomes a label
        rather than a boundary. The pairing is therefore required in both
        directions rather than merely expected.

        **A blank agency means the creator's own.** Only for a role that may
        have one, and only when the creator has one themselves. Left alone it
        would mean *unconfined* — an account wider than the person making it,
        the one shape this form must never produce.
        """
        role = attrs.get("role", getattr(self.instance, "role", None))

        if role == Role.SUPER_ADMIN:
            granting = "role" in attrs and (
                self.instance is None or self.instance.role != Role.SUPER_ADMIN
            )
            if granting and me is not None and me.role != Role.SUPER_ADMIN.value:
                raise serializers.ValidationError(
                    {"role": "Only a super administrator can grant that role."}
                )
            if attrs.get("agency") or getattr(self.instance, "agency_id", None):
                raise serializers.ValidationError(
                    {"agency": "A super administrator belongs to no agency."}
                )
            return

        mine = me.visible_agency_id() if me is not None else None
        if mine is not None and not attrs.get("agency"):
            attrs["agency"] = Agency.objects.get(pk=mine)

        # Only when the pairing is actually being set. Accounts predating this
        # release are agency admins with no agency; re-checking what is already
        # stored would make every one of them uneditable, including uneditable
        # by the administrator trying to give them the agency that fixes it.
        if self.instance is not None and "role" not in attrs and "agency" not in attrs:
            return

        agency = attrs.get("agency", getattr(self.instance, "agency", None))
        if role == Role.AGENCY_ADMIN and agency is None:
            raise serializers.ValidationError(
                {"agency": "An agency administrator must belong to an agency — "
                           "it is what limits them to it."}
            )

    def _apply_password(self, user, password):
        if password:
            user.set_password(password)
            user.save(update_fields=["password"])

    def create(self, validated_data):
        password = validated_data.pop("password", None)
        wards = validated_data.pop("scope_wards", [])
        user = User(**validated_data)
        user.set_password(password)
        user.save()
        user.scope_wards.set(wards)
        return user

    def update(self, instance, validated_data):
        password = validated_data.pop("password", None)
        user = super().update(instance, validated_data)
        self._apply_password(user, password)
        return user
