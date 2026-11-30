"""Route planning helpers: walking order, distance/time estimates, route health.

Everything here works from the holdings' verified GPS pins. Distances are
straight-line (haversine) between consecutive stops — a road network is not
available — so the figures are estimates for planning, not for pay.
"""

from __future__ import annotations

import datetime as dt
import math
from collections import defaultdict

from django.db import transaction
from django.db.models import Count, Q
from django.utils import timezone

from swms.customers.models import Holding, HoldingStatus

#: Planning speed of a collector pushing a van between buildings.
WALK_KMH = 4.0
#: Minutes spent at one building (ring, wait, take the bins, scan).
MINUTES_PER_STOP = 2.0
#: Extra minutes for every household after the first in one building.
MINUTES_PER_EXTRA_HOUSEHOLD = 0.5
#: Above this many stops the 2-opt pass is skipped (it is O(n²) per sweep).
TWO_OPT_LIMIT = 250


def _point(holding) -> tuple[float, float] | None:
    if holding.lat is None or holding.lng is None:
        return None
    return float(holding.lat), float(holding.lng)


def distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Great-circle distance in metres."""
    lat1, lng1 = map(math.radians, a)
    lat2, lng2 = map(math.radians, b)
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lng2 - lng1) / 2) ** 2
    return 2 * 6_371_000 * math.asin(math.sqrt(h))


def path_length(points: list[tuple[float, float]]) -> float:
    return sum(distance_m(points[i], points[i + 1]) for i in range(len(points) - 1))


def best_order(points: dict[str, tuple[float, float]]) -> list[str]:
    """A short open walk through every point.

    Starts at one end of the spread (the point farthest from the centre), goes
    to the nearest unvisited point each time, then untangles crossings with
    2-opt. Good enough for a street round of a few dozen buildings.
    """
    ids = list(points)
    if len(ids) <= 2:
        return ids
    centre = (
        sum(p[0] for p in points.values()) / len(ids),
        sum(p[1] for p in points.values()) / len(ids),
    )
    start = max(ids, key=lambda i: (distance_m(points[i], centre), i))
    order = [start]
    left = set(ids) - {start}
    while left:
        here = points[order[-1]]
        nxt = min(left, key=lambda i: (distance_m(here, points[i]), i))
        order.append(nxt)
        left.remove(nxt)

    if len(order) <= TWO_OPT_LIMIT:
        improved = True
        while improved:
            improved = False
            for i in range(1, len(order) - 1):
                for j in range(i + 1, len(order)):
                    a, b = points[order[i - 1]], points[order[i]]
                    c = points[order[j]]
                    d = points[order[j + 1]] if j + 1 < len(order) else None
                    before = distance_m(a, b) + (distance_m(c, d) if d else 0)
                    after = distance_m(a, c) + (distance_m(b, d) if d else 0)
                    if after + 0.01 < before:
                        order[i:j + 1] = reversed(order[i:j + 1])
                        improved = True
    return order


def order_holdings(holdings: list[Holding]) -> list[str]:
    """Holding ids in walking order; buildings without a pin keep their place at the end."""
    pinned = {h.id: p for h in holdings if (p := _point(h))}
    unpinned = [h.id for h in holdings if h.id not in pinned]
    return best_order(pinned) + unpinned


@transaction.atomic
def optimise_route(route) -> None:
    holdings = list(
        Holding.objects.filter(route_stop__route=route).order_by("route_stop__seq")
    )
    route.resequence(order_holdings(holdings))


#: Climbing to each floor above the ground in a building collected floor by floor.
MINUTES_PER_FLOOR = 1


def _climb_minutes(holding) -> int:
    if getattr(holding, "collection_point", "single") == "single":
        return 0
    return MINUTES_PER_FLOOR * max((getattr(holding, "floors", 0) or 0) - 1, 0)


def estimate(holdings: list[Holding], households: dict[str, int]) -> dict:
    """Distance and minutes for walking `holdings` in the given order."""
    points = [p for h in holdings if (p := _point(h))]
    metres = path_length(points)
    walking = metres / 1000 / WALK_KMH * 60
    at_doors = sum(
        MINUTES_PER_STOP + MINUTES_PER_EXTRA_HOUSEHOLD * max(households.get(h.id, 1) - 1, 0)
        + _climb_minutes(h)
        for h in holdings
    )
    return {"distanceM": round(metres), "estMinutes": round(walking + at_doors)}


def window_minutes(route) -> int:
    start = dt.datetime.combine(dt.date.today(), route.window_start)
    end = dt.datetime.combine(dt.date.today(), route.window_end)
    return max(round((end - start).total_seconds() / 60), 0)


def route_health(routes, days: int = 7) -> dict[str, dict]:
    """Per-route planning figures for the Route Plan cards.

    `collectedPct` compares collected visits over the last `days` days with the
    stops that were active on the route (one visit per building per day). It is
    a planning signal, not the daily report: days a route did not run count
    against it.
    """
    routes = list(routes)
    route_ids = [r.id for r in routes]
    holdings = defaultdict(list)
    for h in (
        Holding.objects.filter(route_stop__route_id__in=route_ids)
        .annotate(active_households=Count("households", filter=Q(households__status=HoldingStatus.ACTIVE)))
        .select_related("route_stop")
        .order_by("route_stop__route_id", "route_stop__seq")
    ):
        holdings[h.route_stop.route_id].append(h)

    since = timezone.localdate() - dt.timedelta(days=days - 1)
    from .models import Visit, VisitStatus  # local: models imports nothing from here

    tallies = defaultdict(lambda: {"collected": 0, "skipped": 0})
    for row in (
        Visit.objects.filter(route_id__in=route_ids, served_on__gte=since)
        .values("route_id", "status")
        .annotate(n=Count("pk"))
    ):
        if row["status"] == VisitStatus.COLLECTED:
            tallies[row["route_id"]]["collected"] += row["n"]
        elif row["status"] == VisitStatus.SKIPPED:
            tallies[row["route_id"]]["skipped"] += row["n"]

    from swms.complaints.models import Complaint, ComplaintType

    missed = defaultdict(int)
    for row in (
        Complaint.objects.filter(
            type=ComplaintType.MISSED_COLLECTION,
            holding__route_stop__route_id__in=route_ids,
            opened__date__gte=since,
        )
        .values("holding__route_stop__route_id")
        .annotate(n=Count("pk"))
    ):
        missed[row["holding__route_stop__route_id"]] = row["n"]

    out = {}
    for route in routes:
        stops = holdings.get(route.id, [])
        active = [h for h in stops if h.status == HoldingStatus.ACTIVE]
        counts = {h.id: h.active_households for h in stops}
        figures = estimate(active, counts)
        running = sum(
            1 for back in range(days) if route.runs_on(timezone.localdate() - dt.timedelta(days=back))
        )
        expected = len(active) * running
        tally = tallies[route.id]
        out[route.id] = {
            **figures,
            "windowMinutes": window_minutes(route),
            "stops": len(stops),
            "activeStops": len(active),
            "inactiveStops": len(stops) - len(active),
            "unpinnedStops": sum(1 for h in stops if _point(h) is None),
            "households": sum(h.active_households for h in active),
            "collected": tally["collected"],
            "skipped": tally["skipped"],
            "expected": expected,
            "collectedPct": round(100 * tally["collected"] / expected) if expected else None,
            "missedComplaints": missed[route.id],
            "days": days,
        }
    return out


def routable_by_road(ward_id: str, agency_id: str | None = None) -> dict:
    """Verified, active holdings of a ward that are on no route, grouped by road.

    Returns {road: [holdings]} for holdings with a road, in the road's sort order.
    """
    queryset = Holding.objects.filter(
        ward_id=ward_id,
        route_stop__isnull=True,
        verified=True,
        status=HoldingStatus.ACTIVE,
        road__isnull=False,
    ).select_related("road")
    if agency_id is not None:
        queryset = queryset.filter(agency_id=agency_id)
    groups: dict = defaultdict(list)
    for h in queryset.order_by("road__sort_order", "road__name", "holding_no"):
        groups[h.road].append(h)
    return groups


def route_performance(routes, date_from: dt.date, date_to: dt.date) -> list[dict]:
    """Per-route results for a date range, for the Route Plan performance tab.

    `due` is active stops × the days in the range the route runs (its `days`).
    Holdings registered mid-range count from the start; this is a planning
    view, not the audited daily close.
    """
    from swms.complaints.models import Complaint, ComplaintType

    from .models import FlatMiss, SkipReason, Visit, VisitSource, VisitStatus

    routes = list(routes)
    ids = [r.id for r in routes]
    active_stops = defaultdict(int)
    for row in (
        Holding.objects.filter(route_stop__route_id__in=ids, status=HoldingStatus.ACTIVE)
        .values("route_stop__route_id")
        .annotate(n=Count("pk"))
    ):
        active_stops[row["route_stop__route_id"]] = row["n"]

    blank = lambda: {"confirmed": 0, "auto": 0, "skipped": 0, "missed": 0, "reasons": defaultdict(int)}  # noqa: E731
    cells = defaultdict(blank)
    for v in Visit.objects.filter(
        route_id__in=ids, served_on__gte=date_from, served_on__lte=date_to
    ).values("route_id", "status", "source", "reason"):
        cell = cells[v["route_id"]]
        if v["status"] == VisitStatus.COLLECTED:
            cell["auto" if v["source"] == VisitSource.AUTO else "confirmed"] += 1
        elif v["reason"] == SkipReason.COMPLAINT:
            cell["missed"] += 1
        else:
            cell["skipped"] += 1
            if v["reason"]:
                cell["reasons"][v["reason"]] += 1

    complaints = defaultdict(int)
    for row in (
        Complaint.objects.filter(
            holding__route_stop__route_id__in=ids,
            opened__date__gte=date_from, opened__date__lte=date_to,
        )
        .values("holding__route_stop__route_id")
        .annotate(n=Count("pk"))
    ):
        complaints[row["holding__route_stop__route_id"]] = row["n"]

    flats_missed = defaultdict(int)
    for row in (
        FlatMiss.objects.filter(
            visit__route_id__in=ids, visit__served_on__gte=date_from, visit__served_on__lte=date_to,
        )
        .values("visit__route_id")
        .annotate(n=Count("pk"))
    ):
        flats_missed[row["visit__route_id"]] = row["n"]

    span = (date_to - date_from).days + 1
    out = []
    for route in routes:
        running = sum(1 for i in range(span) if route.runs_on(date_from + dt.timedelta(days=i)))
        due = active_stops[route.id] * running
        c = cells[route.id]
        collected = c["confirmed"] + c["auto"]
        top = max(c["reasons"].items(), key=lambda kv: kv[1])[0] if c["reasons"] else ""
        out.append({
            "route": route.id, "name": route.name, "ward": route.ward_id, "active": route.active,
            "runningDays": running, "due": due,
            "confirmed": c["confirmed"], "auto": c["auto"], "skipped": c["skipped"], "missed": c["missed"],
            "notRecorded": max(due - collected - c["skipped"] - c["missed"], 0),
            "collectedPct": round(100 * collected / due) if due else None,
            "topSkipReason": top, "complaints": complaints[route.id],
            # Flats left out of buildings that were otherwise collected.
            "flatsMissed": flats_missed[route.id],
        })
    return out
