"""The Data Entry Operator: holdings, households and surveys — and only their own."""

from __future__ import annotations

from django.test import TestCase
from rest_framework.test import APIClient

from swms.catalog.models import HoldingType, Road, Ward, Zone
from swms.common.roles import Role
from swms.customers.models import Holding

from .authentication import data_entry_may
from .models import ScopeKind, User


class DataEntryTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        zone = Zone.objects.create(id="Z-03", name="Sonadanga")
        cls.ward = Ward.objects.create(id="W-14", name="Ward 14", zone=zone)
        cls.road = Road.objects.create(ward=cls.ward, name="KDA Avenue")
        cls.holding_type = HoldingType.objects.create(id="pucca", key="opt.h", label="Pucca")
        cls.me = User.objects.create_user(
            phone="01700000101", name="Entry One", role=Role.DATA_ENTRY.value,
            scope_kind=ScopeKind.WARD,
        )
        cls.me.scope_wards.add(cls.ward)
        cls.other = User.objects.create_user(
            phone="01700000102", name="Entry Two", role=Role.DATA_ENTRY.value,
            scope_kind=ScopeKind.WARD,
        )
        cls.other.scope_wards.add(cls.ward)

    def client_for(self, user):
        client = APIClient()
        client.force_authenticate(user)
        return client

    def make(self, number, user):
        return Holding.objects.create(
            ward=self.ward, road=self.road, holding_no=number, holding_type=self.holding_type,
            owner_name="Owner", created_by=user,
        )

    def test_sees_and_edits_only_own_holdings(self):
        mine = self.make("1", self.me)
        theirs = self.make("2", self.other)
        client = self.client_for(self.me)
        res = client.get("/api/holdings/")
        ids = [row["id"] for row in res.json()["results"]]
        self.assertEqual(ids, [mine.id])
        self.assertEqual(client.get(f"/api/holdings/{theirs.id}/").status_code, 404)
        self.assertEqual(
            client.patch(f"/api/holdings/{theirs.id}/", {"ownerName": "X"}, format="json").status_code, 404
        )
        self.assertEqual(
            client.patch(f"/api/holdings/{mine.id}/", {"ownerName": "New"}, format="json").status_code, 200
        )

    def test_a_new_holding_is_stamped_with_its_creator(self):
        client = self.client_for(self.me)
        res = client.post("/api/holdings/", {
            "ward": self.ward.id, "road": self.road.name, "holdingNo": "9", "ownerName": "Owner",
            "holdingType": self.holding_type.id,
        }, format="json")
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(Holding.objects.get(pk=res.json()["id"]).created_by, self.me)
        self.assertEqual(res.json()["enteredBy"], "Entry One")

    def test_other_endpoints_are_closed(self):
        # A real token: the gate sits in authentication, which
        # `force_authenticate` skips.
        from rest_framework_simplejwt.tokens import RefreshToken

        client = APIClient()
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {RefreshToken.for_user(self.me).access_token}")
        self.assertEqual(client.get("/api/holdings/").status_code, 200)
        for path in ("/api/routes/", "/api/visits/", "/api/bills/", "/api/complaints/",
                     "/api/collectors/", "/api/holdings/unplanned/"):
            self.assertEqual(client.get(path).status_code, 403, path)

    def test_the_allow_list(self):
        self.assertTrue(data_entry_may("POST", "/api/holdings/"))
        self.assertTrue(data_entry_may("GET", "/api/catalog/"))
        self.assertFalse(data_entry_may("POST", "/api/wards/"))
        self.assertFalse(data_entry_may("POST", "/api/holdings/import/"))
        self.assertFalse(data_entry_may("GET", "/api/reports/dashboard/"))

    def test_a_supervisor_may_create_a_data_entry_operator(self):
        boss = User.objects.create_user(
            phone="01700000103", name="Boss", role=Role.SUPERVISOR.value, scope_kind=ScopeKind.WARD,
        )
        boss.scope_wards.add(self.ward)
        res = self.client_for(boss).post("/api/users/", {
            "phone": "01700000104", "name": "New Entry", "role": "data_entry",
            "password": "Entry-pass-2026",
            "scopeKind": "ward", "scopeWards": [self.ward.id],
        }, format="json")
        self.assertEqual(res.status_code, 201, res.content)
