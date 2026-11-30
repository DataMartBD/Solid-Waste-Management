"""The daily round, server-side.

This is the counterpart of `src/utils/collection.js`. Route ownership and stop
order used to be recomputed in the browser from three arrays, which meant the
supervisor's Routes view and the collector's own round could only agree by
accident. Here the plan is read once, from the tables that enforce it, and both
screens call the same function.

Two rules the mock left to the UI are enforced here instead:

* one visit per holding per day — collection is holding-wise, so the round is a
  list of buildings, each scanned once; correcting a mistaken skip updates that
  row rather than adding a second one (the table constrains it too);
* a skip carries a reason, because that is the first thing a supervisor is asked
  for when a holding disputes a missed collection.
"""

from __future__ import annotations

from datetime import timedelta

from django.db import transaction
from django.db.models import Count, Q
from django.utils import timezone

from swms.agencies.services import stamp_agency_for
from swms.common.exceptions import DomainError
from swms.common.realtime import COLLECTOR_STATUS, VISIT_RECORDED, publish
from swms.customers.models import Holding, HoldingStatus

from .models import (
    Assignment, Attendance, AttendanceDay, Collector, FlatMiss, Route, RouteStop, SkipReason, Visit,
    VisitStatus,
)

#: A stop with no visit row for the day *is* pending; there is no such column.
PENDING = "pending"


def _as_float(value):
    return float(value) if value is not None else None


def _error_text(exc) -> str:
    """Flatten a DRF/domain error into one line for the bulk report."""
    detail = getattr(exc, "detail", None)
    if isinstance(detail, dict):
        parts = []
        for field, messages in detail.items():
            if not isinstance(messages, list):
                messages = [messages]
            parts.append(f"{field}: {' '.join(str(m) for m in messages)}")
        return "; ".join(parts)
    if isinstance(detail, list):
        return "; ".join(str(m) for m in detail)
    return str(detail if detail is not None else exc)


# --------------------------------------------------------------------------- #
# Recording work
# --------------------------------------------------------------------------- #


@transaction.atomic
def record_visit(
    holding,
    *,
    collector=None,
    status: str = VisitStatus.COLLECTED,
    at=None,
    accuracy: int | None = None,
    lat=None,
    lng=None,
    source: str = "",
    reason: str = "",
    note: str = "",
    synced: bool = True,
    user=None,
) -> Visit:
    """Create or update the one visit for (holding, today).

    The mock appended a row per tap, so undoing a skip left two records for one
    holding and every count downstream had to guess which one was current. The
    day's row is reused instead, which is also what the table's
    `(holding, served_on)` constraint demands.

    `qr` and `route` are taken from the holding rather than from the client:
    the tag is copied so an audit reads what was on the building at the time,
    and the route is whatever the planner laid out, not what the device believes.
    """
    if not isinstance(holding, Holding):
        holding = (
            Holding.objects.select_related("route_stop").filter(pk=holding).first()
        )
    if holding is None:
        raise DomainError("No such holding.", code="unknown_holding")

    status = str(status)
    if status == VisitStatus.SKIPPED and not reason:
        raise DomainError("A skipped stop needs a reason.", code="reason_required")

    at = at or timezone.now()
    served_on = timezone.localtime(at).date()
    stop = getattr(holding, "route_stop", None)

    values = {
        "collector": collector,
        # Stamped, not derived: see the note on `Visit.agency`. Resolved as of
        # the day served so a round synced late is credited to whoever employed
        # the collector then, not to whoever does now.
        "agency": stamp_agency_for(collector, served_on),
        "route_id": stop.route_id if stop else None,
        "qr": holding.qr or "",
        "status": status,
        "at": at,
        "accuracy": accuracy,
        "lat": lat,
        "lng": lng,
        "source": source or "",
        # A correction to 'collected' must clear the old reason, or the check
        # constraint's intent survives as stale text on the row.
        "reason": "" if status == VisitStatus.COLLECTED else reason,
        "note": note or "",
        "synced": synced,
        "recorded_by": user if getattr(user, "is_authenticated", False) else None,
    }

    visit = Visit.objects.filter(holding=holding, served_on=served_on).first()
    if visit is None:
        visit = Visit(holding=holding)
    for field, value in values.items():
        setattr(visit, field, value)
    visit.save()

    publish(
        VISIT_RECORDED,
        {
            "id": visit.id,
            "holding": visit.holding_id,
            "collector": visit.collector_id,
            "route": visit.route_id,
            "ward": holding.ward_id,
            "status": visit.status,
            "at": visit.at.isoformat(),
            "lat": _as_float(visit.lat),
            "lng": _as_float(visit.lng),
        },
        agency_id=visit.agency_id,
    )
    return visit


@transaction.atomic
def record_flat_misses(
    holding,
    *,
    households=(),
    building: bool = False,
    reason: str = SkipReason.NO_ONE,
    collector=None,
    at=None,
    accuracy=None,
    lat=None,
    lng=None,
    user=None,
) -> Visit:
    """Collect a floor-by-floor (or "both") building with some flats left out.

    The building is recorded collected, and only the flats named are written
    as missed. `building=True` marks the building part of a "both" holding
    missed. Repeating the call replaces the collector's list for the day (an
    empty list means every flat was collected); flats a complaint named stay.
    Leaving everything out is a skip of the whole building, not this.
    """
    from swms.customers.models import CollectionPoint

    if not isinstance(holding, Holding):
        holding = Holding.objects.select_related("route_stop").filter(pk=holding).first()
    if holding is None:
        raise DomainError("No such holding.", code="unknown_holding")
    if holding.is_single_point:
        raise DomainError(
            f"Holding {holding.holding_no} is collected at one place, not by flat.",
            code="single_point",
        )
    if reason not in SkipReason.values or reason == SkipReason.COMPLAINT:
        raise DomainError("Pick why the flats were missed.", code="reason_required")
    if building and holding.collection_point != CollectionPoint.BOTH:
        raise DomainError("This holding has no separate building part.", code="no_building_part")

    flats = {
        h.id: h for h in holding.households.filter(status=HoldingStatus.ACTIVE)
    }
    wanted = list(dict.fromkeys(households or []))
    unknown = [h for h in wanted if h not in flats]
    if unknown:
        raise DomainError(
            f"Not an active flat of holding {holding.holding_no}: {', '.join(unknown)}.",
            code="unknown_flat",
        )
    whole = len(wanted) == len(flats) and (
        building or holding.collection_point != CollectionPoint.BOTH
    )
    if flats and whole:
        raise DomainError(
            "Every flat was missed: skip the whole building instead.", code="all_missed"
        )

    visit = record_visit(
        holding, collector=collector, status=VisitStatus.COLLECTED, at=at,
        accuracy=accuracy, lat=lat, lng=lng, source="manual", user=user,
    )
    recorder = user if getattr(user, "is_authenticated", False) else None
    visit.flat_misses.filter(source=FlatMiss.COLLECTOR).delete()
    kept = set(visit.flat_misses.values_list("household_id", flat=True))
    rows = [
        FlatMiss(visit=visit, household_id=h, reason=reason, recorded_by=recorder)
        for h in wanted if h not in kept
    ]
    if building and None not in kept:
        rows.append(FlatMiss(visit=visit, household=None, reason=reason, recorded_by=recorder))
    FlatMiss.objects.bulk_create(rows)
    return visit


def bulk_record_visits(rows, user=None) -> dict:
    """Take an offline queue upload.

    Every row is recorded in its own transaction so one unusable row cannot cost
    a collector a morning's work; the caller gets told exactly which indices
    failed and why. Rows arrive marked unsynced on the device and are stored
    synced — reaching here *is* the sync.
    """
    from .serializers import RecordVisitSerializer

    saved: list[str] = []
    failed: list[dict] = []

    for index, row in enumerate(rows):
        serializer = RecordVisitSerializer(data=row, context={"user": user})
        try:
            serializer.is_valid(raise_exception=True)
            data = serializer.validated_data
            visit = record_visit(
                data["holding"],
                collector=data.get("collector"),
                status=data.get("status", VisitStatus.COLLECTED),
                at=data.get("at"),
                accuracy=data.get("accuracy"),
                lat=data.get("lat"),
                lng=data.get("lng"),
                source=data.get("source", ""),
                reason=data.get("reason", ""),
                note=data.get("note", ""),
                synced=True,
                user=user,
            )
            saved.append(visit.id)
        except Exception as exc:  # noqa: BLE001 — one bad row must not sink the batch
            failed.append({"index": index, "error": _error_text(exc)})

    return {"saved": saved, "failed": failed}


def set_attendance(collector: Collector, attendance: str, user=None) -> Collector:
    """Record a depot check-in or an absence.

    Only attendance moves: `status` says where a collector is right now and is
    driven by their work, so marking somebody absent must not silently claim they
    are off route.
    """
    collector.attendance = attendance
    collector.save(update_fields=["attendance", "updated_at"])
    # Day-by-day history for the attendance report (the field above is only the latest).
    now = timezone.now()
    day, _ = AttendanceDay.objects.get_or_create(
        collector=collector, day=timezone.localtime(now).date(),
        defaults={"status": attendance, "recorded_by": user},
    )
    day.status = attendance
    day.recorded_by = user or day.recorded_by
    if attendance == Attendance.CHECKED_IN and day.first_in is None:
        day.first_in = now
    day.save()
    publish(
        COLLECTOR_STATUS,
        {
            "id": collector.id,
            "name": collector.name,
            "ward": collector.ward_id,
            "status": collector.status,
            "attendance": collector.attendance,
        },
        agency_id=collector.agency_id,
    )
    return collector


def reset_daily_attendance(*, today=None, dry_run: bool = False) -> int:
    """Start the day with nobody checked in: "Checked in" from an earlier day becomes "Absent".

    A collector checked in *today* (an `AttendanceDay` row for today) keeps it,
    and one already marked absent is left alone. No history row is written —
    the reset is not somebody marking them absent, so the attendance report
    still shows the day as "no record" until they are actually marked.
    Idempotent and cheap, so it rides on `close_collection_day`, which the
    server's scheduler runs every 15 minutes, and has a command of its own.
    """
    today = today or timezone.localdate()
    stale = Collector.objects.filter(attendance=Attendance.CHECKED_IN).exclude(attendance_days__day=today)
    if dry_run:
        return stale.count()
    return stale.update(attendance=Attendance.ABSENT, updated_at=timezone.now())


# --------------------------------------------------------------------------- #
# Reading the round
# --------------------------------------------------------------------------- #


def assignment_for(collector_id: str) -> Assignment | None:
    """The collector's live plan. At most one is active — the table enforces it."""
    return (
        Assignment.objects.filter(collector_id=collector_id, active=True)
        .prefetch_related("route_links")
        .first()
    )


def routes_for_collector(collector_id: str, day=None) -> list[Route]:
    """The routes a collector holds, in the order they were assigned.

    With `day`, only the routes that run on that weekday.
    """
    assignment = assignment_for(collector_id)
    if assignment is None:
        return []
    ordered_ids = [link.route_id for link in assignment.route_links.all()]
    by_id = {
        route.id: route
        for route in Route.objects.filter(pk__in=ordered_ids, active=True).prefetch_related(
            "stops"
        )
    }
    return [
        by_id[rid] for rid in ordered_ids
        if rid in by_id and (day is None or by_id[rid].runs_on(day))
    ]


def round_for_collector(collector_id: str, day=None, *, user=None) -> list[dict]:
    """One collector's stops for one day, in walking order.

    The plan is authoritative: the round is exactly what a supervisor laid out,
    route after route, stop after stop — not re-sorted by progress, because the
    collector reads the list the way they walk the street. Each stop carries its
    route so somebody holding a morning road and an afternoon one can see where
    the first ends.

    `user` narrows the result to the wards that user may see, matching every
    other endpoint; a city-wide user sees the whole round.
    """
    day = day or timezone.localdate()
    routes = routes_for_collector(collector_id, day)
    if not routes:
        return []

    stop_rows = (
        RouteStop.objects.filter(
            route_id__in=[route.id for route in routes],
            holding__status=HoldingStatus.ACTIVE,
        )
        # A stop is a building, and so is a collection: one scan, one visit per
        # holding, however many families live in it. The family count is shown
        # so the collector knows how big the pickup is.
        .select_related("holding", "holding__road")
        .prefetch_related("holding__households")
        .annotate(
            units=Count(
                "holding__households",
                filter=Q(holding__households__status=HoldingStatus.ACTIVE),
            )
        )
        .order_by("route_id", "seq")
    )
    if user is not None:
        ward_ids = user.visible_ward_ids()
        if ward_ids is not None:
            stop_rows = stop_rows.filter(holding__ward_id__in=ward_ids)
        agency_id = user.visible_agency_id()
        if agency_id is not None:
            stop_rows = stop_rows.filter(holding__agency_id=agency_id)

    by_route: dict[str, list[RouteStop]] = {}
    for stop in stop_rows:
        by_route.setdefault(stop.route_id, []).append(stop)

    holding_ids = [stop.holding_id for stops in by_route.values() for stop in stops]
    visits = {
        visit.holding_id: visit
        for visit in Visit.objects.filter(
            holding_id__in=holding_ids, served_on=day
        ).prefetch_related("flat_misses")
    }

    stops: list[dict] = []
    seen: set[str] = set()
    for route in routes:
        for stop in by_route.get(route.id, []):
            # A building sits on exactly one route (RouteStop is one-to-one on
            # holding), so this only guards a plan repaired mid-read.
            if stop.holding_id in seen:
                continue
            seen.add(stop.holding_id)
            stops.append(_stop_payload(stop, route, visits.get(stop.holding_id)))
    return stops


def _flats_of(holding) -> list[dict]:
    """The active flats of a building collected by floor, in floor order."""
    if holding.is_single_point:
        return []
    rows = [h for h in holding.households.all() if h.status == HoldingStatus.ACTIVE]
    rows.sort(key=lambda h: (h.floor or "", h.unit or ""))
    return [{"id": h.id, "unit": h.unit, "floor": h.floor, "head": h.head} for h in rows]


def _misses_of(visit: Visit | None) -> list[dict]:
    if visit is None:
        return []
    return [
        {"household": m.household_id, "reason": m.reason, "source": m.source}
        for m in visit.flat_misses.all()
    ]


def _stop_payload(stop: RouteStop, route: Route, visit: Visit | None) -> dict:
    holding = stop.holding
    missed = _misses_of(visit)
    return {
        "holding": holding.id,
        "holdingNo": holding.holding_no,
        "routeId": route.id,
        "routeName": route.name,
        "seq": stop.seq,
        "head": holding.owner_name,
        "road": holding.road.name if holding.road_id else "",
        "ward": holding.ward_id,
        "lat": _as_float(holding.lat),
        "lng": _as_float(holding.lng),
        "qr": holding.qr,
        "dues": holding.dues,
        "tier": holding.tier_id,
        "phone": holding.owner_phone,
        "units": getattr(stop, "units", 0),
        "visitStatus": visit.status if visit else PENDING,
        "at": visit.at.isoformat() if visit else None,
        # The round table prints the GPS accuracy under the collection time.
        "accuracy": visit.accuracy if visit else None,
        "visitId": visit.id if visit else None,
        "synced": visit.synced if visit else None,
        "by": visit.collector_id if visit else None,
        # Floor-by-floor and "both" buildings: the flats, and any left out today.
        "collectionPoint": holding.collection_point,
        "flats": _flats_of(holding),
        "missedFlats": missed,
    }


def count_by_status(stops) -> dict:
    """The three buckets always sum to `all` — anything else is still waiting."""
    collected = sum(1 for stop in stops if stop["visitStatus"] == VisitStatus.COLLECTED)
    skipped = sum(1 for stop in stops if stop["visitStatus"] == VisitStatus.SKIPPED)
    return {
        "all": len(stops),
        "collected": collected,
        "skipped": skipped,
        "pending": len(stops) - collected - skipped,
    }


# --------------------------------------------------------------------------- #
# Scanning
# --------------------------------------------------------------------------- #


def parse_scan(raw) -> dict | None:
    """Pull a holding id and/or tag out of a scan.

    Building tags encode `SWMS|<holding id>|<qr tag>`. Collectors also key a tag
    in by hand when a label is too worn to scan, so a bare `HLD-…` or `SS-…` is
    accepted, and anything else is still tried as a tag rather than refused.
    """
    text = str(raw or "").strip()
    if not text:
        return None

    upper = text.upper()
    if upper.startswith("SWMS|"):
        parts = upper.split("|")
        holding_id = parts[1] if len(parts) > 1 else ""
        tag = parts[2] if len(parts) > 2 else ""
        if not holding_id and not tag:
            return None
        return {"id": holding_id or None, "qr": tag or None}
    if upper.startswith("HLD-"):
        return {"id": upper, "qr": None}
    if upper.startswith("SS-"):
        return {"id": None, "qr": upper}
    return {"id": None, "qr": upper}


def match_scan(raw, collector_id: str, day=None, *, user=None) -> dict:
    """Resolve a scan against one collector's round.

    The four failures are distinct on purpose. 'otherRoute' is a wrong-round
    mistake the collector can fix on the spot; 'unknown' is an unregistered or
    damaged tag that needs the office; 'alreadyCollected' stops a double entry;
    'unreadable' means the camera got nothing.
    """
    parsed = parse_scan(raw)
    if parsed is None:
        return {"ok": False, "reason": "unreadable"}

    stops = round_for_collector(collector_id, day, user=user)
    for stop in stops:
        if _matches(parsed, stop["holding"], stop["qr"]):
            if stop["visitStatus"] == VisitStatus.COLLECTED:
                return {"ok": False, "reason": "alreadyCollected", "stop": stop}
            return {"ok": True, "stop": stop}

    predicate = Q()
    if parsed["id"]:
        predicate |= Q(pk=parsed["id"])
    if parsed["qr"]:
        predicate |= Q(qr__iexact=parsed["qr"])
    elsewhere = (
        Holding.objects.select_related("road").filter(predicate).first() if predicate else None
    )
    if elsewhere is not None:
        return {
            "ok": False,
            "reason": "otherRoute",
            "holding": {
                "holding": elsewhere.id,
                "holdingNo": elsewhere.holding_no,
                "head": elsewhere.owner_name,
                "road": elsewhere.road.name if elsewhere.road_id else "",
                "ward": elsewhere.ward_id,
                "qr": elsewhere.qr,
            },
        }
    return {"ok": False, "reason": "unknown", "code": parsed["qr"] or parsed["id"]}


def _matches(parsed: dict, holding_id: str, tag: str | None) -> bool:
    if parsed["id"] and holding_id == parsed["id"]:
        return True
    return bool(parsed["qr"] and tag and tag.upper() == parsed["qr"])


# --------------------------------------------------------------------------- #
# Performance figures
# --------------------------------------------------------------------------- #


def refresh_collector_metrics(collector=None, *, days: int = 30) -> int:
    """Recompute `on_time` and `coverage` from the visit log.

    Both are whole percentages over the trailing `days` days, ending today.

    **coverage** — collected visits ÷ planned stop-days. A planned stop-day is one
    stop on one of the collector's currently assigned active routes, on one day
    they actually worked (a day with at least one visit of any kind). Days off do
    not count against them, which is why the denominator uses worked days rather
    than the calendar.

    **on_time** — collected visits whose `at`, read as a local time of day, fell
    inside the route's window, ÷ collected visits that can be judged. A visit with
    no route attached has no window to compare with, so it is left out of both
    sides instead of being scored as a miss.

    Returns the number of collectors updated. The mock carried both figures as
    seeded columns nobody recalculated; here they are stamped with
    `metrics_updated_at` so a stale number is visibly stale.
    """
    if collector is None:
        rows = list(Collector.objects.all())
    elif isinstance(collector, Collector):
        rows = [collector]
    else:
        rows = list(Collector.objects.filter(pk=collector))
    if not rows:
        return 0

    ids = [row.id for row in rows]
    since = timezone.localdate() - timedelta(days=days - 1)

    # Counted in holdings: a stop is a building, and so is a visit.
    planned = {
        entry["route_stop__route__assignment_links__assignment__collector_id"]:
            entry["total"]
        for entry in Holding.objects.filter(
            status=HoldingStatus.ACTIVE,
            route_stop__route__active=True,
            route_stop__route__assignment_links__assignment__active=True,
            route_stop__route__assignment_links__assignment__collector_id__in=ids,
        )
        .values("route_stop__route__assignment_links__assignment__collector_id")
        .annotate(total=Count("id", distinct=True))
    }

    by_collector: dict[str, list[Visit]] = {row.id: [] for row in rows}
    for visit in Visit.objects.filter(
        collector_id__in=ids, served_on__gte=since
    ).select_related("route"):
        by_collector[visit.collector_id].append(visit)

    stamp = timezone.now()
    for row in rows:
        visits = by_collector.get(row.id, [])
        worked_days = {visit.served_on for visit in visits}
        collected = [visit for visit in visits if visit.status == VisitStatus.COLLECTED]

        stop_days = planned.get(row.id, 0) * len(worked_days)
        row.coverage = _percent(len(collected), stop_days)

        judged = [visit for visit in collected if visit.route_id]
        punctual = [visit for visit in judged if _within_window(visit)]
        row.on_time = _percent(len(punctual), len(judged))
        row.metrics_updated_at = stamp

    Collector.objects.bulk_update(rows, ["on_time", "coverage", "metrics_updated_at"])
    return len(rows)


def _percent(part: int, whole: int) -> int:
    if not whole:
        return 0
    # Clamped: a collector who served a holding twice over the window would
    # otherwise report more than 100% coverage and fail the column's validator.
    return min(100, round(100 * part / whole))


def _within_window(visit: Visit) -> bool:
    moment = timezone.localtime(visit.at).time()
    return visit.route.window_start <= moment <= visit.route.window_end
