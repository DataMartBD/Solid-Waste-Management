"""Field-operations tests.

The frontend logic these replace lived in `src/utils/collection.js`, so the cases
below are the rules that file encoded and the mock data could not enforce: only a
verified holding may be routed, a holding is visited once a day, a skip carries a
reason, and a collector reads their own round and nobody else's.

Reference rows are built inline rather than loaded from a fixture — the seed is a
separate concern and a test that depends on it stops being a test of this app.
"""

from __future__ import annotations

from datetime import datetime, time, timedelta

from django.test import TestCase, override_settings
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from swms.accounts.models import ScopeKind, User
from swms.catalog.models import (
    CustomerType,
    HoldingType,
    PaymentMode,
    Road,
    StorageType,
    SuitableTime,
    Tier,
    Ward,
    Zone,
)
from swms.common.exceptions import DomainError
from swms.common.roles import Role
from swms.customers.models import Holding, Household

from .models import Assignment, Collector, Route, RouteStop, Visit, VisitStatus
from .serializers import RouteSerializer
from .services import match_scan, record_visit, refresh_collector_metrics, round_for_collector


class FieldOpsData(TestCase):
    """Reference data, two wards and a small set of holdings."""

    @classmethod
    def setUpTestData(cls):
        zone = Zone.objects.create(id="Z-03", name="Sonadanga")
        cls.ward = Ward.objects.create(id="W-14", name="Ward 14 — Sonadanga", zone=zone)
        cls.other_ward = Ward.objects.create(id="W-15", name="Ward 15 — Nirala", zone=zone)
        cls.road = Road.objects.create(ward=cls.ward, name="KDA Avenue")
        cls.other_road = Road.objects.create(ward=cls.other_ward, name="Nirala Cross Road")

        cls.tier = Tier.objects.create(
            id="residential_standard",
            key="opt.tier.residential_standard",
            label="Residential — standard",
            charge=150,
        )
        cls.customer_type = CustomerType.objects.create(
            id="household", key="opt.customerType.household", label="Household"
        )
        cls.storage = StorageType.objects.create(
            id="bin", key="opt.storage.bin", label="Covered bin"
        )
        cls.holding_type = HoldingType.objects.create(
            id="pucca", key="opt.holdingType.pucca", label="Pucca"
        )
        cls.suitable_time = SuitableTime.objects.create(
            id="morning", key="opt.suitableTime.morning", label="Morning"
        )
        cls.payment_mode = PaymentMode.objects.create(
            id="cash", key="opt.paymentMode.cash", label="Cash"
        )

    @classmethod
    def make_holding(cls, holding_no, *, verified=True, ward=None, road=None):
        return Holding.objects.create(
            ward=ward or cls.ward,
            road=road or cls.road,
            holding_no=holding_no,
            holding_type=cls.holding_type,
            owner_name=f"Owner {holding_no}",
            owner_phone="01711000000",
            lat=22.836000 if verified else None,
            lng=89.530000 if verified else None,
            verified=verified,
        )

    @classmethod
    def make_household(cls, holding, *, verified=True, ward=None, road=None, dues=0, unit=""):
        """A family, and the building it sits in if that does not exist yet.

        The building is signed up for service on the way: tier, payment mode
        and dues are the holding's, since every operation is holding-wise.
        Address and pin belong to the holding and are mirrored down on save.
        """
        parent = Holding.objects.filter(
            ward=ward or cls.ward, road=road or cls.road, holding_no=holding
        ).first() or cls.make_holding(holding, verified=verified, ward=ward, road=road)
        parent.tier = cls.tier
        parent.payment_mode = cls.payment_mode
        parent.dues = dues
        parent.save(update_fields=["tier", "payment_mode", "dues"])
        return Household.objects.create(
            holding=parent,
            unit=unit,
            head=f"Head {holding}{unit}",
            phone="01711000000",
            customer_type=cls.customer_type,
            storage=cls.storage,
            holding_type=cls.holding_type,
            suitable_time=cls.suitable_time,
        )

    @classmethod
    def make_route(cls, name, *, ward=None, households=()):
        """A route. `households` is taken as the families to walk.

        A stop is a *building*, so the households are mapped to theirs and
        repeats collapse — which is exactly what routing two flats of one block
        means.
        """
        route = Route.objects.create(
            name=name,
            ward=ward or cls.ward,
            window_start=time(6, 0),
            window_end=time(9, 30),
        )
        if households:
            seen, holdings = set(), []
            for household in households:
                if household.holding_id in seen:
                    continue
                seen.add(household.holding_id)
                holdings.append(household.holding_id)
            route.resequence(holdings)
        return route

    @classmethod
    def make_collector(cls, name="Rafiq Mia", *, ward=None):
        return Collector.objects.create(name=name, ward=ward or cls.ward)

    @classmethod
    def assign(cls, collector, routes):
        assignment = Assignment.objects.create(collector=collector)
        assignment.set_routes([route.id for route in routes])
        return assignment


class RoutePlanningTests(FieldOpsData):
    """`isRoutable` and "a round stays in its ward", now enforced server-side."""

    def test_unverified_holding_cannot_be_routed(self):
        route = self.make_route("KDA Avenue")
        unverified = self.make_holding("142/B", verified=False)

        serializer = RouteSerializer(instance=route, data={"stops": [unverified.id]}, partial=True)

        self.assertFalse(serializer.is_valid())
        self.assertIn("stops", serializer.errors)
        # The planner needs to know *which* building was refused.
        self.assertIn(unverified.id, str(serializer.errors["stops"]))
        self.assertEqual(RouteStop.objects.count(), 0)

    def test_holding_from_another_ward_cannot_be_routed(self):
        route = self.make_route("KDA Avenue")
        stray = self.make_holding("7", ward=self.other_ward, road=self.other_road)

        serializer = RouteSerializer(instance=route, data={"stops": [stray.id]}, partial=True)

        self.assertFalse(serializer.is_valid())
        self.assertIn(stray.id, str(serializer.errors["stops"]))

    def test_verified_holdings_are_saved_in_the_given_order(self):
        route = self.make_route("KDA Avenue")
        first = self.make_holding("1")
        second = self.make_holding("2")

        serializer = RouteSerializer(
            instance=route, data={"stops": [second.id, first.id]}, partial=True
        )
        self.assertTrue(serializer.is_valid(), serializer.errors)
        serializer.save()

        self.assertEqual(
            list(route.stops.order_by("seq").values_list("holding_id", "seq")),
            [(second.id, 1), (first.id, 2)],
        )


class RecordVisitTests(FieldOpsData):
    """One row per holding per day, and a skip that explains itself."""

    def setUp(self):
        self.household = self.make_household("142/B")
        self.collector = self.make_collector()
        self.route = self.make_route("KDA Avenue", households=[self.household])

    def test_second_visit_on_the_same_day_updates_the_first(self):
        skipped = record_visit(
            self.household.holding,
            collector=self.collector,
            status=VisitStatus.SKIPPED,
            reason="noOne",
        )
        corrected = record_visit(
            self.household.holding, collector=self.collector, status=VisitStatus.COLLECTED
        )

        self.assertEqual(Visit.objects.filter(holding=self.household.holding).count(), 1)
        self.assertEqual(corrected.id, skipped.id)
        self.assertEqual(corrected.status, VisitStatus.COLLECTED)
        # Correcting a skip must not leave the old reason behind on the row.
        self.assertEqual(corrected.reason, "")

    def test_visit_takes_its_tag_and_route_from_the_plan(self):
        visit = record_visit(self.household.holding, collector=self.collector)

        self.assertEqual(visit.qr, self.household.holding.qr)
        self.assertEqual(visit.route_id, self.route.id)

    def test_a_skip_without_a_reason_is_rejected(self):
        with self.assertRaises(DomainError):
            record_visit(
                self.household.holding, collector=self.collector, status=VisitStatus.SKIPPED
            )
        self.assertEqual(Visit.objects.count(), 0)

    def test_yesterdays_visit_does_not_settle_today(self):
        yesterday = timezone.now() - timedelta(days=1)
        record_visit(self.household.holding, collector=self.collector, at=yesterday)

        record_visit(self.household.holding, collector=self.collector, status=VisitStatus.SKIPPED,
                     reason="locked")

        self.assertEqual(Visit.objects.filter(holding=self.household.holding).count(), 2)


class RoundTests(FieldOpsData):
    """`stopsForCollector`, server-side: plan order, day scoping, no repeats."""

    def setUp(self):
        self.first = self.make_household("1", dues=300)
        self.second = self.make_household("2")
        self.third = self.make_household("3")
        self.collector = self.make_collector()
        self.morning = self.make_route("KDA Avenue", households=[self.second, self.first])
        self.afternoon = self.make_route("Majid Sarani", households=[self.third])
        self.assign(self.collector, [self.morning, self.afternoon])

    def test_round_follows_the_planner_order_and_lists_each_holding_once(self):
        stops = round_for_collector(self.collector.id, timezone.localdate())

        self.assertEqual(
            [stop["holding"] for stop in stops],
            [self.second.holding_id, self.first.holding_id, self.third.holding_id],
        )
        self.assertEqual(len({stop["holding"] for stop in stops}), len(stops))
        self.assertEqual(
            [stop["routeId"] for stop in stops],
            [self.morning.id, self.morning.id, self.afternoon.id],
        )
        self.assertEqual([stop["seq"] for stop in stops], [1, 2, 1])

    def test_visit_status_reflects_todays_work_only(self):
        record_visit(self.first.holding, collector=self.collector)
        record_visit(
            self.second.holding, collector=self.collector, status=VisitStatus.SKIPPED, reason="noWaste"
        )
        record_visit(
            self.third.holding, collector=self.collector, at=timezone.now() - timedelta(days=1)
        )

        by_id = {
            stop["holding"]: stop for stop in round_for_collector(self.collector.id)
        }

        self.assertEqual(by_id[self.first.holding_id]["visitStatus"], "collected")
        self.assertEqual(by_id[self.second.holding_id]["visitStatus"], "skipped")
        # Yesterday's collection leaves today's stop to be worked.
        self.assertEqual(by_id[self.third.holding_id]["visitStatus"], "pending")
        self.assertIsNone(by_id[self.third.holding_id]["at"])
        self.assertEqual(by_id[self.first.holding_id]["by"], self.collector.id)
        self.assertEqual(by_id[self.first.holding_id]["dues"], 300)
        self.assertEqual(by_id[self.first.holding_id]["road"], self.road.name)
        self.assertIsInstance(by_id[self.first.holding_id]["lat"], float)

    def test_a_collector_with_no_assignment_has_no_round(self):
        self.assertEqual(round_for_collector(self.make_collector("Nobody").id), [])


class ScanTests(FieldOpsData):
    """The four `matchScan` outcomes a collector has to be able to tell apart."""

    def setUp(self):
        self.on_round = self.make_household("1")
        self.elsewhere = self.make_household("2")
        self.collector = self.make_collector()
        self.route = self.make_route("KDA Avenue", households=[self.on_round])
        self.assign(self.collector, [self.route])

    def test_blank_scan_is_unreadable(self):
        result = match_scan("", self.collector.id)
        self.assertEqual(result, {"ok": False, "reason": "unreadable"})

    def test_tag_on_the_round_matches(self):
        result = match_scan(self.on_round.holding.scan_payload, self.collector.id)
        self.assertTrue(result["ok"])
        self.assertEqual(result["stop"]["holding"], self.on_round.holding_id)

    def test_a_second_scan_reports_already_collected(self):
        record_visit(self.on_round.holding, collector=self.collector)

        result = match_scan(self.on_round.holding.qr, self.collector.id)

        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "alreadyCollected")
        self.assertEqual(result["stop"]["holding"], self.on_round.holding_id)

    def test_a_known_holding_off_the_round_reports_other_route(self):
        result = match_scan(self.elsewhere.holding_id, self.collector.id)

        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "otherRoute")
        self.assertEqual(result["holding"]["holding"], self.elsewhere.holding_id)

    def test_an_unregistered_tag_is_unknown(self):
        result = match_scan("SS-ZZZZZZ", self.collector.id)

        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "unknown")
        self.assertEqual(result["code"], "SS-ZZZZZZ")


class MetricsTests(FieldOpsData):
    """Coverage and on-time, recomputed rather than seeded."""

    def setUp(self):
        self.household = self.make_household("1")
        self.other = self.make_household("2")
        self.collector = self.make_collector()
        self.route = self.make_route("KDA Avenue", households=[self.household, self.other])
        self.assign(self.collector, [self.route])

    def test_half_the_stops_worked_is_half_coverage(self):
        record_visit(self.household.holding, collector=self.collector)

        refresh_collector_metrics(self.collector)
        self.collector.refresh_from_db()

        # One collection against two planned stops on the one day worked.
        self.assertEqual(self.collector.coverage, 50)
        self.assertIsNotNone(self.collector.metrics_updated_at)

    def test_a_collection_outside_the_window_is_not_on_time(self):
        today = timezone.localdate()
        inside = timezone.make_aware(datetime.combine(today, time(7, 30)))
        outside = timezone.make_aware(datetime.combine(today, time(14, 0)))
        record_visit(self.household.holding, collector=self.collector, at=inside)
        record_visit(self.other.holding, collector=self.collector, at=outside)

        refresh_collector_metrics(self.collector)
        self.collector.refresh_from_db()

        self.assertEqual(self.collector.on_time, 50)


@override_settings(ROOT_URLCONF="swms.fieldops.urls")
class RoundAccessTests(FieldOpsData):
    """A collector reads their own round. The other pages are for supervisors."""

    def setUp(self):
        self.mine = self.make_household("1")
        self.theirs = self.make_household("2")
        self.me = self.make_collector("Rafiq Mia")
        self.them = self.make_collector("Shahin Alam")
        self.assign(self.me, [self.make_route("KDA Avenue", households=[self.mine])])
        self.assign(self.them, [self.make_route("Majid Sarani", households=[self.theirs])])

        self.user = User.objects.create_user(
            phone="01711000001",
            name="Rafiq Mia",
            role=Role.COLLECTOR,
            scope_kind=ScopeKind.WARD,
            collector=self.me,
        )
        self.user.scope_wards.add(self.ward)
        self.client = APIClient()
        self.client.force_authenticate(user=self.user)

    def test_a_collector_asking_for_another_round_gets_their_own(self):
        response = self.client.get(
            reverse("collection-round"), {"collector": self.them.id}
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["collector"], self.me.id)
        self.assertEqual(
            [stop["holding"] for stop in response.data["stops"]], [self.mine.holding_id]
        )
        self.assertEqual(response.data["counts"], {"all": 1, "collected": 0, "skipped": 0, "pending": 1})

    def test_a_collector_login_with_no_staff_record_is_refused(self):
        stranger = User.objects.create_user(
            phone="01711000002", name="Unlinked", role=Role.COLLECTOR
        )
        client = APIClient()
        client.force_authenticate(user=stranger)

        response = client.get(reverse("collection-round"), {"collector": self.me.id})

        self.assertEqual(response.status_code, 403)

    def test_a_supervisor_may_read_any_round(self):
        supervisor = User.objects.create_user(
            phone="01711000003",
            name="Supervisor",
            role=Role.SUPERVISOR,
            scope_kind=ScopeKind.CITY,
        )
        client = APIClient()
        client.force_authenticate(user=supervisor)

        response = client.get(reverse("collection-round"), {"collector": self.them.id})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.data["collector"], self.them.id)
        self.assertEqual(
            [stop["holding"] for stop in response.data["stops"]], [self.theirs.holding_id]
        )


@override_settings(ROOT_URLCONF="swms.fieldops.urls")
class OfflineQueueTests(FieldOpsData):
    """One unusable row must not cost a collector the rest of their queue."""

    def setUp(self):
        self.household = self.make_household("1")
        self.collector = self.make_collector()
        self.assign(self.collector, [self.make_route("KDA Avenue", households=[self.household])])

        self.user = User.objects.create_user(
            phone="01711000004",
            name="Supervisor",
            role=Role.SUPERVISOR,
            scope_kind=ScopeKind.CITY,
        )
        self.client = APIClient()
        self.client.force_authenticate(user=self.user)

    def test_bulk_upload_reports_the_bad_row_and_saves_the_rest(self):
        response = self.client.post(
            reverse("visit-bulk"),
            {
                "rows": [
                    {
                        "holding": self.household.holding_id,
                        "collector": self.collector.id,
                        "status": "collected",
                        "source": "scan",
                    },
                    {"holding": "HLD-KCC-999999", "status": "collected"},
                    {"holding": self.household.holding_id, "status": "skipped"},
                ]
            },
            format="json",
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(response.data["saved"]), 1)
        self.assertEqual([row["index"] for row in response.data["failed"]], [1, 2])
        visit = Visit.objects.get(holding=self.household.holding)
        self.assertTrue(visit.synced)


class CollectorWardsApiTests(TestCase):
    """A collector serves several wards of one city; `zone` is the home ward."""

    def setUp(self):
        from swms.catalog.models import City, Ward, Zone

        kcc = City.objects.create(id="KCC", name="Khulna City Corporation")
        jcc = City.objects.create(id="JPS", name="Jashore Pourashova")
        z1 = Zone.objects.create(id="Z-1", name="Zone 1", city=kcc)
        z9 = Zone.objects.create(id="Z-9", name="Zone 9", city=jcc)
        self.w1 = Ward.objects.create(id="W-1", name="Ward 1", zone=z1)
        self.w2 = Ward.objects.create(id="W-2", name="Ward 2", zone=z1)
        self.j1 = Ward.objects.create(id="J-1", name="Ward 1", zone=z9)
        admin = User.objects.create_user(
            phone="01900445599", name="Admin", role=Role.SUPER_ADMIN, scope_kind=ScopeKind.CITY,
        )
        self.client = APIClient()
        self.client.force_authenticate(admin)

    def test_create_with_several_wards_sets_the_home_ward(self):
        response = self.client.post(
            reverse("collector-list"), {"name": "Rafiq", "wards": ["W-2", "W-1"]}, format="json"
        )
        self.assertEqual(response.status_code, 201, response.json())
        self.assertEqual(response.json()["zone"], "W-2")
        self.assertEqual(sorted(response.json()["wards"]), ["W-1", "W-2"])

    def test_wards_of_two_cities_are_refused(self):
        response = self.client.post(
            reverse("collector-list"), {"name": "Rafiq", "wards": ["W-1", "J-1"]}, format="json"
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("wards", response.json()["fields"])

    def test_at_least_one_ward_is_required(self):
        response = self.client.post(
            reverse("collector-list"), {"name": "Rafiq", "wards": []}, format="json"
        )
        self.assertEqual(response.status_code, 400)

    def test_old_clients_sending_only_zone_still_work(self):
        response = self.client.post(
            reverse("collector-list"), {"name": "Rafiq", "zone": "W-1"}, format="json"
        )
        self.assertEqual(response.status_code, 201, response.json())
        self.assertEqual(response.json()["wards"], ["W-1"])

    def test_dropping_the_home_ward_moves_it(self):
        collector = Collector.objects.create(name="Rafiq", ward=self.w1)
        collector.wards.set([self.w1, self.w2])
        response = self.client.patch(
            reverse("collector-detail", args=[collector.id]), {"wards": ["W-2"]}, format="json"
        )
        self.assertEqual(response.status_code, 200, response.json())
        self.assertEqual(response.json()["zone"], "W-2")
        self.assertEqual(response.json()["wards"], ["W-2"])


class RoutePlanningPhaseOneTests(FieldOpsData):
    """Routes from roads, GPS ordering and the route health figures."""

    def setUp(self):
        self.admin = User.objects.create_user(
            phone="01900445511", name="Planner", role=Role.SUPER_ADMIN, scope_kind=ScopeKind.CITY,
        )
        self.client = APIClient()
        self.client.force_authenticate(self.admin)

    def pinned(self, holding_no, lat, lng, **kwargs):
        holding = self.make_holding(holding_no, **kwargs)
        holding.lat, holding.lng = lat, lng
        holding.save(update_fields=["lat", "lng"])
        return holding

    def test_best_order_walks_a_street_end_to_end(self):
        from .planning import best_order

        # Five buildings along a line, given scrambled.
        points = {"c": (22.0, 89.002), "a": (22.0, 89.000), "e": (22.0, 89.004),
                  "b": (22.0, 89.001), "d": (22.0, 89.003)}
        order = best_order(points)
        self.assertIn(order, (list("abcde"), list("edcba")))

    def test_optimise_reorders_stops_and_keeps_unpinned_last(self):
        far = self.pinned("3", 22.0, 89.004)
        near = self.pinned("1", 22.0, 89.000)
        mid = self.pinned("2", 22.0, 89.002)
        route = self.make_route("KDA Avenue")
        route.resequence([far.id, near.id, mid.id])
        unpinned = self.pinned("4", 22.0, 89.001)
        Holding.objects.filter(pk=unpinned.pk).update(lat=None, lng=None)
        RouteStop.objects.create(route=route, holding=unpinned, seq=4)

        response = self.client.post(reverse("route-optimise", args=[route.id]))

        self.assertEqual(response.status_code, 200, response.json())
        stops = response.json()["stops"]
        self.assertIn(stops[:3], ([near.id, mid.id, far.id], [far.id, mid.id, near.id]))
        self.assertEqual(stops[3], unpinned.id)

    def test_from_roads_makes_one_route_per_road_with_only_plannable_holdings(self):
        second_road = Road.objects.create(ward=self.ward, name="Majid Sarani")
        a = self.pinned("1", 22.0, 89.000)
        b = self.pinned("2", 22.0, 89.001)
        c = self.pinned("9", 22.0, 89.002, road=second_road)
        unverified = self.make_holding("5", verified=False)
        inactive = self.pinned("6", 22.0, 89.003)
        Holding.objects.filter(pk=inactive.pk).update(status="inactive")

        response = self.client.post(
            reverse("route-from-roads"),
            {"ward": self.ward.id, "windowStart": "07:00", "windowEnd": "10:00"}, format="json",
        )

        self.assertEqual(response.status_code, 201, response.json())
        body = response.json()
        self.assertEqual(len(body["created"]), 2)
        self.assertEqual(body["holdings"], 3)
        kda = Route.objects.get(name="KDA Avenue")
        self.assertEqual(set(kda.holding_ids()), {a.id, b.id})
        self.assertEqual(kda.window_start, time(7, 0))
        self.assertEqual(Route.objects.get(name="Majid Sarani").holding_ids(), [c.id])
        self.assertFalse(RouteStop.objects.filter(holding__in=[unverified, inactive]).exists())

    def test_from_roads_gives_each_route_its_roads_agency(self):
        from swms.agencies.models import Agency

        agency = Agency.objects.create(name="Green Co", short_code="GC")
        second_road = Road.objects.create(ward=self.ward, name="Majid Sarani")
        owned = self.pinned("1", 22.0, 89.000)
        Holding.objects.filter(pk=owned.pk).update(agency=agency)
        self.pinned("9", 22.0, 89.002, road=second_road)

        self.client.post(reverse("route-from-roads"), {"ward": self.ward.id}, format="json")

        self.assertEqual(Route.objects.get(name="KDA Avenue").agency_id, agency.id)
        self.assertIsNone(Route.objects.get(name="Majid Sarani").agency_id)

    def test_from_roads_extends_a_route_already_named_after_the_road(self):
        on_route = self.pinned("1", 22.0, 89.000)
        route = self.make_route("kda avenue")
        route.resequence([on_route.id])
        new = self.pinned("2", 22.0, 89.001)

        response = self.client.post(reverse("route-from-roads"), {"ward": self.ward.id}, format="json")

        self.assertEqual(response.status_code, 200, response.json())
        self.assertEqual(response.json()["extended"], [route.id])
        self.assertEqual(Route.objects.count(), 1)
        self.assertEqual(set(route.holding_ids()), {on_route.id, new.id})

    def test_from_roads_refuses_a_ward_outside_the_planners_area(self):
        supervisor = User.objects.create_user(
            phone="01900445512", name="Ward sup", role=Role.SUPERVISOR, scope_kind=ScopeKind.WARD,
        )
        supervisor.scope_wards.set([self.other_ward])
        client = APIClient()
        client.force_authenticate(supervisor)
        response = client.post(reverse("route-from-roads"), {"ward": self.ward.id}, format="json")
        self.assertEqual(response.status_code, 400)

    def test_health_reports_size_time_and_collection(self):
        a = self.pinned("1", 22.0, 89.000)
        b = self.pinned("2", 22.0, 89.010)  # about 1 km east
        inactive = self.pinned("3", 22.0, 89.011)
        Holding.objects.filter(pk=inactive.pk).update(status="inactive")
        for holding in (a, b):
            Household.objects.create(
                holding=holding, head="Head", phone="01711000000",
                customer_type=self.customer_type, storage=self.storage,
                holding_type=self.holding_type, suitable_time=self.suitable_time,
            )
        route = self.make_route("KDA Avenue")
        route.resequence([a.id, b.id, inactive.id])
        Visit.objects.create(
            holding=a, route=route, status=VisitStatus.COLLECTED,
            at=timezone.now(), served_on=timezone.localdate(),
        )

        response = self.client.get(reverse("route-health"), {"days": 2})

        self.assertEqual(response.status_code, 200)
        figures = response.json()[route.id]
        self.assertEqual(figures["stops"], 3)
        self.assertEqual(figures["inactiveStops"], 1)
        self.assertEqual(figures["households"], 2)
        self.assertAlmostEqual(figures["distanceM"], 1032, delta=15)
        self.assertEqual(figures["windowMinutes"], 210)
        self.assertEqual(figures["expected"], 4)
        self.assertEqual(figures["collected"], 1)
        self.assertEqual(figures["collectedPct"], 25)


class RouteDaysTests(FieldOpsData):
    """A route runs only on its own weekdays; on a day off nothing is due."""

    def setUp(self):
        from swms.catalog.models import City

        self.city = City.objects.create(id="KCC", name="Khulna City Corporation")
        Zone.objects.filter(pk=self.ward.zone_id).update(city=self.city)
        self.household = self.make_household("1")
        self.route = self.make_route("KDA Avenue", households=[self.household])
        self.collector = self.make_collector()
        self.assign(self.collector, [self.route])
        self.today = timezone.localdate()

    def off_today(self):
        self.route.days = "".join(str(d) for d in range(7) if d != self.today.weekday())
        self.route.save(update_fields=["days"])

    def test_every_day_by_default(self):
        self.assertEqual(Route.objects.get(pk=self.route.pk).days, "0123456")
        self.assertEqual(len(round_for_collector(self.collector.id, self.today)), 1)

    def test_day_off_leaves_the_round_and_the_due_list(self):
        from .collection_day import due_holdings

        self.off_today()
        self.assertEqual(round_for_collector(self.collector.id, self.today), [])
        self.assertFalse(due_holdings(self.city, self.today).exists())
        tomorrow = self.today + timedelta(days=1)
        self.assertTrue(due_holdings(self.city, tomorrow).exists())

    def test_days_are_a_list_of_weekdays_on_the_wire(self):
        serializer = RouteSerializer(instance=self.route, data={"days": [5, 6, 0, 0]}, partial=True)
        self.assertTrue(serializer.is_valid(), serializer.errors)
        serializer.save()
        self.route.refresh_from_db()
        self.assertEqual(self.route.days, "056")
        self.assertEqual(RouteSerializer(self.route).data["days"], [0, 5, 6])

    def test_a_route_needs_at_least_one_valid_day(self):
        for bad in ([], [7], ["x"]):
            serializer = RouteSerializer(instance=self.route, data={"days": bad}, partial=True)
            self.assertFalse(serializer.is_valid(), bad)
            self.assertIn("days", serializer.errors)


class RoutePhaseThreeTests(FieldOpsData):
    """Missed-pickup complaints follow the route; per-route performance figures."""

    def setUp(self):
        from swms.catalog.models import City

        city = City.objects.create(id="KCC", name="Khulna City Corporation")
        Zone.objects.filter(pk=self.ward.zone_id).update(city=city)
        self.household = self.make_household("1")
        self.route = self.make_route("KDA Avenue", households=[self.household])
        self.collector = self.make_collector()
        self.assign(self.collector, [self.route])

    def test_missed_pickup_complaint_goes_to_the_routes_collector(self):
        from swms.complaints import services

        complaint = services.open_complaint(holding=self.household.holding, type="missed_collection")

        complaint.refresh_from_db()
        self.assertEqual(complaint.assigned_id, self.collector.id)
        self.assertEqual(complaint.status, "assigned")

    def test_other_complaints_and_holdings_off_route_stay_unassigned(self):
        from swms.complaints import services

        overflow = services.open_complaint(holding=self.household.holding, type="overflow")
        loose = self.make_household("2")
        missed = services.open_complaint(holding=loose.holding, type="missed_collection")

        self.assertIsNone(overflow.assigned_id)
        self.assertIsNone(missed.assigned_id)

    def test_an_inactive_collector_is_not_given_the_complaint(self):
        from swms.complaints import services

        Collector.objects.filter(pk=self.collector.pk).update(active=False)
        complaint = services.open_complaint(holding=self.household.holding, type="missed_collection")
        self.assertIsNone(complaint.assigned_id)

    def test_performance_counts_due_on_working_days_and_visit_outcomes(self):
        from datetime import date

        from .planning import route_performance

        monday = date(2026, 11, 23)
        self.route.days = "012345"  # not Sunday
        self.route.save(update_fields=["days"])
        Visit.objects.create(
            holding=self.household.holding, route=self.route, status=VisitStatus.COLLECTED,
            at=timezone.make_aware(datetime(2026, 11, 23, 7, 0)), served_on=monday,
        )
        Visit.objects.create(
            holding=self.household.holding, route=self.route, status=VisitStatus.SKIPPED,
            reason="locked", at=timezone.make_aware(datetime(2026, 11, 24, 7, 0)),
            served_on=monday + timedelta(days=1),
        )

        [row] = route_performance([self.route], monday, monday + timedelta(days=6))

        self.assertEqual(row["runningDays"], 6)
        self.assertEqual(row["due"], 6)
        self.assertEqual(row["confirmed"], 1)
        self.assertEqual(row["skipped"], 1)
        self.assertEqual(row["notRecorded"], 4)
        self.assertEqual(row["collectedPct"], 17)
        self.assertEqual(row["topSkipReason"], "locked")


class FlatCollectionTests(FieldOpsData):
    """Floor-by-floor buildings: one visit, with only the missed flats written."""

    def setUp(self):
        from swms.catalog.models import City

        city = City.objects.create(id="KCC", name="Khulna City Corporation")
        Zone.objects.filter(pk=self.ward.zone_id).update(city=city)
        self.city = city
        self.a = self.make_household("7", unit="1A")
        self.b = self.make_household("7", unit="2A")
        self.holding = self.a.holding
        self.holding.collection_point = "floor"
        self.holding.floors = 3
        self.holding.save()
        self.route = self.make_route("KDA Avenue", households=[self.a])
        self.collector = self.make_collector()
        self.assign(self.collector, [self.route])

    def test_missed_flat_keeps_the_building_collected(self):
        from .models import FlatMiss
        from .services import record_flat_misses

        visit = record_flat_misses(self.holding, households=[self.b.id], reason="locked",
                                   collector=self.collector)
        self.assertEqual(visit.status, VisitStatus.COLLECTED)
        self.assertEqual(list(visit.flat_misses.values_list("household_id", flat=True)), [self.b.id])
        # Repeating replaces the list; an empty list means all collected.
        record_flat_misses(self.holding, households=[], reason="locked")
        self.assertFalse(FlatMiss.objects.exists())
        # Undo (deleting the visit) takes the flats with it.
        record_flat_misses(self.holding, households=[self.a.id], reason="noOne")
        Visit.objects.all().delete()
        self.assertFalse(FlatMiss.objects.exists())

    def test_every_flat_missed_is_a_skip_not_a_partial(self):
        from .services import record_flat_misses

        with self.assertRaises(DomainError):
            record_flat_misses(self.holding, households=[self.a.id, self.b.id], reason="locked")

    def test_single_point_refuses_flats(self):
        from .services import record_flat_misses

        self.holding.collection_point = "single"
        self.holding.save()
        with self.assertRaises(DomainError):
            record_flat_misses(self.holding, households=[self.a.id], reason="locked")

    def test_round_lists_flats_and_misses(self):
        from .services import record_flat_misses

        record_flat_misses(self.holding, households=[self.b.id], reason="locked")
        [stop] = round_for_collector(self.collector.id)
        self.assertEqual([f["unit"] for f in stop["flats"]], ["1A", "2A"])
        self.assertEqual(stop["missedFlats"][0]["household"], self.b.id)

    def test_flat_complaint_misses_only_that_flat_at_close(self):
        from swms.complaints import services

        from .collection_day import close_day

        today = timezone.localdate()
        services.open_complaint(holding=self.holding, household=self.b, type="missed_collection")
        close_day(self.city, today, force=True)
        visit = Visit.objects.get(holding=self.holding, served_on=today)
        self.assertEqual(visit.status, VisitStatus.COLLECTED)
        self.assertEqual(
            list(visit.flat_misses.values_list("household_id", "source")), [(self.b.id, "complaint")]
        )

    def test_flat_complaint_after_close_marks_the_flat(self):
        from swms.complaints import services

        from .collection_day import close_day

        today = timezone.localdate()
        close_day(self.city, today, force=True)
        services.open_complaint(holding=self.holding, household=self.a, type="missed_collection")
        visit = Visit.objects.get(holding=self.holding, served_on=today)
        self.assertEqual(visit.status, VisitStatus.COLLECTED)
        self.assertEqual(visit.flat_misses.get().household_id, self.a.id)

    def test_flats_missed_endpoint(self):
        user = User.objects.create_user(phone="01700000999", name="Admin", role=Role.SUPER_ADMIN.value)
        client = APIClient()
        client.force_authenticate(user)
        res = client.post("/api/visits/flats-missed/", {
            "holding": self.holding.id, "households": [self.b.id], "reason": "locked",
        }, format="json")
        self.assertEqual(res.status_code, 201, res.content)
        self.assertEqual(res.json()["missedFlats"][0]["household"], self.b.id)

    def test_climbing_floors_adds_to_the_estimate(self):
        from .planning import estimate

        flat = estimate([self.holding], {self.holding.id: 2})
        self.holding.collection_point = "single"
        single = estimate([self.holding], {self.holding.id: 2})
        self.assertEqual(flat["estMinutes"] - single["estMinutes"], 2)

    def test_performance_counts_missed_flats(self):
        from .planning import route_performance
        from .services import record_flat_misses

        record_flat_misses(self.holding, households=[self.b.id], reason="locked")
        today = timezone.localdate()
        [row] = route_performance([self.route], today, today)
        self.assertEqual(row["flatsMissed"], 1)
