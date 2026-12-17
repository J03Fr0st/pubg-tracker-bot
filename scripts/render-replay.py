"""Render a squad replay from the bot's overview and PUBG telemetry."""

import bisect
import json
import math
import os
import subprocess
import sys
from collections import defaultdict, namedtuple
from datetime import datetime
from functools import lru_cache
from pathlib import Path

if hasattr(os, "nice"):
    try:
        os.nice(10)
    except OSError:
        pass

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.ndimage import gaussian_filter

folder = Path(sys.argv[1])
match = json.loads((folder / "match.json").read_text(encoding="utf8"))
events, names, width = match["events"], match["players"], match["width"]

ink = "#071520"
white = "#f3f8fc"
grey = "#a4bbcb"
gold = "#ffd375"
knock_yellow = "#ffd84d"
out_red = "#ff6b63"
colors = ["#39ebff", "#ff89de", "#ffb443", "#aaff60"]
enemy_palette = ["#ff6e5c", "#ff9e44", "#d28aff", "#ff7eb6", "#ff5e8a", "#f5a962"]
enemy_color = enemy_palette[0]

tracks = defaultdict(list)
vitals_log = defaultdict(list)
vehicle_log = defaultdict(list)
loadout_log = defaultdict(list)
current_loadout = {n: {"weapons": [], "helmet": 0, "vest": 0} for n in names}
stats = defaultdict(list)
teams, landings, jumps = {}, {}, []
LifeState = namedtuple("LifeState", "since death_position")
initial_life = LifeState(0.0, None)
life_log = defaultdict(list)
hits, explosive_impacts = [], []
attack_impacts = {}
raw_throwables = []
crates, markers, states, timeline_marks = [], [], [], []
notices = [(0.0, "FLIGHT", "Approach to " + match["name"])]


def seconds(event):
    return datetime.fromisoformat(event["_D"]).timestamp()


def position(actor):
    p = actor["location"]
    return p["x"] / 100, p["y"] / 100


def clamp(val, lo, hi):
    return max(lo, min(hi, val))


def boxes_overlap(a, b, pad=4):
    return not (
        a[2] + pad <= b[0]
        or b[2] + pad <= a[0]
        or a[3] + pad <= b[1]
        or b[3] + pad <= a[1]
    )


start = seconds(next(e for e in events if e["_T"] == "LogMatchStart"))
timed_events = []
for idx, event in enumerate(events):
    t = seconds(event) - start
    if t >= 0:
        timed_events.append((t, idx, event))
timed_events.sort(key=lambda item: (item[0], item[1]))
last_squad_landing = max(
    (t for t, _, e in timed_events
     if e["_T"] == "LogParachuteLanding" and (e.get("character") or {}).get("name") in names),
    default=0,
)


def life_at(n, t):
    # Each transition records its time and the death position, or None on return.
    for state in reversed(life_log.get(n, ())):
        if state.since <= t:
            return state
    return initial_life


def combat_notice(src, verb, dst, weapon):
    actor = src or weapon or "Environment"
    suffix = f" ({weapon})" if src and weapon else ""
    return f"{actor} {verb} {dst}{suffix}"


for t, _, event in timed_events:
    typ = event["_T"]
    c = event.get("character") or {}
    v = event.get("victim") or {}
    a = event.get("killer") or event.get("attacker") or event.get("reviver") or {}
    n, src, dst = c.get("name"), a.get("name"), v.get("name")

    if (
        typ == "LogVehicleLeave"
        and n in names
        and "TransportAircraft" in (event.get("vehicle") or {}).get("vehicleId", "")
    ):
        jumps.append(t)

    if typ == "LogGameStatePeriodic" and event.get("gameState"):
        states.append((t, int((event.get("common") or {}).get("isGame", 0)), event["gameState"]))

    if typ == "LogParachuteLanding" and n:
        if life_at(n, t).death_position is not None:
            life_log[n].append(LifeState(t, None))
            vitals_log[n].append((t, 0, 100.0, False))
        if n not in landings:
            landings[n] = t
            if n in names:
                notices.append((t, "LANDING", n + " landed"))
                if c.get("location"):
                    markers.append((t, position(c), "DROP", colors[names.index(n)]))

    if typ == "LogCarePackageSpawn" and (event.get("itemPackage") or {}).get("location"):
        crates.append({"spawn": t, "land": math.inf, "pos": position(event["itemPackage"])})

    if typ == "LogCarePackageLand" and (event.get("itemPackage") or {}).get("location"):
        cpos = position(event["itemPackage"])
        matched = next(
            (
                crate
                for crate in crates
                if crate["land"] == math.inf and math.dist(crate["pos"], cpos) <= 15
            ),
            None,
        )
        if matched is not None:
            matched["land"] = t
            matched["pos"] = cpos
        else:
            crates.append({"spawn": t, "land": t, "pos": cpos})

    if typ == "LogVehicleRide" and n:
        veh = event.get("vehicle") or {}
        vname = veh.get("name") or veh.get("vehicleId") or "Vehicle"
        vehicle_log[n].append((t, 1, True, vname))

    if typ == "LogVehicleLeave" and n:
        vehicle_log[n].append((t, 2, False, ""))

    if typ == "LogPlayerPosition" and n and n in landings and c.get("isInVehicle") is False:
        vehicle_log[n].append((t, 0, False, ""))

    if typ in ("LogItemEquip", "LogItemUnequip") and n in names and event.get("gear"):
        gear = event["gear"]
        slot = gear.get("slot")
        st = current_loadout[n]
        if slot == "weapon":
            entry = (gear.get("itemId", ""), gear.get("name", ""))
            if typ == "LogItemEquip":
                st["weapons"] = (st["weapons"] + [entry])[-2:]
            else:
                for wi, (wid, wnm) in enumerate(st["weapons"]):
                    if wid == entry[0] or wnm == entry[1]:
                        st["weapons"].pop(wi)
                        break
        elif slot == "helmet":
            st["helmet"] = int(gear.get("level", 0)) if typ == "LogItemEquip" else 0
        elif slot == "vest":
            st["vest"] = int(gear.get("level", 0)) if typ == "LogItemEquip" else 0
        loadout_log[n].append((t, len(loadout_log[n]), tuple(st["weapons"]), st["helmet"], st["vest"]))

    if typ == "LogArmorDestroy" and dst in names and event.get("slot"):
        st = current_loadout[dst]
        slot = event["slot"]
        if slot == "helmet":
            st["helmet"] = 0
        elif slot == "vest":
            st["vest"] = 0
        loadout_log[dst].append(
            (t, len(loadout_log[dst]), tuple(st["weapons"]), st["helmet"], st["vest"])
        )

    if typ == "LogHeal" and n:
        heal_amt = float(event.get("healAmount") or 0)
        if heal_amt > 0:
            base_hp = float(c.get("health") if c.get("health") is not None else 100)
            vitals_log[n].append((t, 1, min(100.0, base_hp + heal_amt), False))

    if typ == "LogPlayerUseThrowable" and src and event.get("throwableKind"):
        apos = position(a) if a.get("location") else None
        raw_throwables.append((t, src, event["throwableKind"], event.get("attackId"), apos))

    if typ == "LogPlayerTakeDamage":
        dmg = float(event.get("damage") or 0)
        if dmg > 0:
            if src in names and dst not in names:
                stats[src].append((t, 0, dmg))
            if dst:
                v_hp = float(v.get("health") if v.get("health") is not None else 100)
                v_dbno = bool(v.get("isDBNO", False))
                vitals_log[dst].append((t, 2, max(0.0, v_hp - dmg), v_dbno))
            if src and a.get("health") is not None:
                vitals_log[src].append(
                    (t, 0, float(a["health"]), bool(a.get("isDBNO", False)))
                )
            cat = event.get("damageTypeCategory", "")
            wname = event.get("weaponName")
            is_sq = src in names or dst in names
            if (
                cat == "Damage_Gun"
                and src
                and dst
                and src != dst
                and a.get("location")
                and v.get("location")
            ):
                hits.append((t, src, dst, position(a), position(v), wname, is_sq))
            elif (
                is_sq
                and src
                and dst
                and src != dst
                and a.get("location")
                and v.get("location")
                and wname
            ):
                explosive_impacts.append((t, src, dst, position(a), position(v), wname, True))
            aid = event.get("attackId")
            if (
                aid is not None and aid != -1 and src
                and v.get("location")
                and cat in ("Damage_Explosion_Grenade", "Damage_Molotov", "Damage_BlueZoneGrenade")
            ):
                attack_impacts.setdefault((src, aid), []).append((t, position(v)))

    for actor in (c, a, v):
        who = actor.get("name")
        if who and life_at(who, t).death_position is None:
            if actor.get("teamId") is not None:
                teams[who] = actor["teamId"]
            if typ != "LogPlayerTakeDamage" and actor.get("health") is not None and t >= 2:
                vitals_log[who].append(
                    (t, 0, float(actor["health"]), bool(actor.get("isDBNO", False)))
                )
            if actor.get("location") and t >= 2:
                x, y = position(actor)
                if 0 < x < width and 0 < y < width:
                    tracks[who].append((t, x, y))

    if typ == "LogPlayerMakeGroggy":
        if dst:
            vitals_log[dst].append((t, 3, 0.0, True))
        if src in names or dst in names:
            notices.append((t, "KNOCK", combat_notice(src, "knocked", dst, event.get("weaponName"))))
            timeline_marks.append((t, "KNOCK"))
            if v.get("location"):
                markers.append((t, position(v), "KNOCK", knock_yellow))

    if typ == "LogPlayerRevive":
        if dst:
            r_hp = max(10.0, float(v.get("health") if v.get("health") is not None else 10))
            vitals_log[dst].append((t, 4, r_hp, False))
        if src in names or dst in names:
            notices.append((t, "REVIVE", f"{src or 'Teammate'} revived {dst}"))
            timeline_marks.append((t, "REVIVE"))
            if v.get("location"):
                markers.append((t, position(v), "REVIVE", "#79ffd0"))

    if typ in ("LogPlayerKill", "LogPlayerKillV2"):
        vpos = position(v) if v.get("location") else None
        if vpos is None and dst and tracks[dst]:
            vpos = (tracks[dst][-1][1], tracks[dst][-1][2])
        if dst:
            life_log[dst].append(LifeState(t, vpos or (-1.0, -1.0)))
            vitals_log[dst].append((t, 5, 0.0, False))
            vehicle_log[dst].append((t, 3, False, ""))
        if src in names or dst in names:
            if dst in names:
                label, color = "OUT", out_red
            else:
                label, color = "KILL", "#bbff75"
                if src in names:
                    stats[src].append((t, 1, 0))
            notices.append((t, label, combat_notice(src, "eliminated", dst, event.get("weaponName"))))
            timeline_marks.append((t, label))
            if v.get("location"):
                markers.append((t, position(v), label, color))

    if typ in ("LogPlayerKill", "LogPlayerKillV2") and t >= last_squad_landing and all(
        life_at(who, t).death_position is not None for who in names
    ):
        break

if not states or any(not tracks[n] for n in names):
    raise ValueError("Incomplete replay telemetry")

for track in tracks.values():
    track.sort()
for vlog in vitals_log.values():
    vlog.sort(key=lambda item: (item[0], item[1]))
for vhclog in vehicle_log.values():
    vhclog.sort(key=lambda item: (item[0], item[1]))
for llog in loadout_log.values():
    llog.sort(key=lambda item: (item[0], item[1]))

throwables = []
for tt, src, kind, aid, apos in raw_throwables:
    impact = next(
        ((dt, p) for dt, p in attack_impacts.get((src, aid), ()) if 0 <= dt - tt <= 15),
        None,
    )
    if impact:
        throwables.append((impact[0], src, kind, impact[1], True))
    elif apos is not None:
        throwables.append((tt, src, kind, apos, False))
throwables.sort(key=lambda item: item[0])

end = max(1.0, max(max(life_at(n, math.inf).since, tracks[n][-1][0]) for n in names))
notices.sort()
landing = min(landings.get(n, end) for n in names)
jump = min(jumps, default=landing * 0.55)
squad = {teams[n] for n in names if n in teams}
opponents = [n for n in tracks if n not in names and teams.get(n) not in squad]

enemy_team_colors = {}


def get_enemy_color(team_id):
    if team_id is None:
        return enemy_palette[0]
    if team_id not in enemy_team_colors:
        enemy_team_colors[team_id] = enemy_palette[len(enemy_team_colors) % len(enemy_palette)]
    return enemy_team_colors[team_id]


def locate(n, t):
    since, dead_pos = life_at(n, t)
    if dead_pos is not None:
        return dead_pos
    track = tracks[n]
    j = bisect.bisect_right(track, (t, math.inf))
    a, b = track[max(0, j - 1)], track[min(j, len(track) - 1)]
    if a[0] < since:
        return b[1], b[2]
    f = min(1.0, max(0.0, (t - a[0]) / max(0.001, b[0] - a[0])))
    return a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2])


def player_vitals(n, t):
    if life_at(n, t).death_position is not None:
        return 0.0, False, True
    vlog = vitals_log.get(n)
    if not vlog:
        return 100.0, False, False
    j = bisect.bisect_right(vlog, (t, math.inf))
    if j == 0:
        return vlog[0][2], vlog[0][3], False
    _, _, hp, dbno = vlog[j - 1]
    return hp, dbno, False


def in_vehicle(n, t):
    if t < landing:
        return False, ""
    vhclog = vehicle_log.get(n)
    if not vhclog:
        return False, ""
    j = bisect.bisect_right(vhclog, (t, math.inf))
    if j == 0:
        return False, ""
    _, _, riding, vname = vhclog[j - 1]
    return riding, vname


def get_loadout(n, t):
    llog = loadout_log.get(n)
    if not llog:
        return (), 0, 0
    j = bisect.bisect_right(llog, (t, math.inf))
    if j == 0:
        return (), 0, 0
    _, _, weapons, helmet, vest = llog[j - 1]
    return weapons, helmet, vest


# Adaptive time-warping: compress quiet looting while expanding combat and rotations.
ticks = np.arange(0, end, 0.025)
if len(ticks) == 0:
    ticks = np.array([0.0])

coarse = np.arange(0, end + 3.0, 3.0)
base_samples = np.empty_like(coarse)
for ci, tc in enumerate(coarse):
    live_sq = [locate(n, tc) for n in names if life_at(n, tc).death_position is None]
    if not live_sq:
        base_samples[ci] = 0.75
        continue
    spd = max(
        (math.dist(locate(n, tc), locate(n, max(life_at(n, tc).since, tc - 10.0))) for n in names),
        default=0.0,
    )
    near_enemy = False
    for opp in opponents:
        if life_at(opp, tc).death_position is not None or tc < tracks[opp][0][0]:
            continue
        opos = locate(opp, tc)
        if min(math.dist(opos, sp) for sp in live_sq) <= 160:
            near_enemy = True
            break
    base_samples[ci] = 0.35 if (spd < 25 and not near_enemy) else 0.75

weights = np.interp(ticks, coarse, base_samples)
weights = gaussian_filter(weights, 20, mode="nearest")
weights[ticks < landing] = np.maximum(weights[ticks < landing], 1.6)
weights[ticks < jump] = 1.3
for at, kind, _ in notices[1:]:
    if kind == "LANDING":
        weights = np.maximum(weights, 4 * np.exp(-(((ticks - at) / 4) ** 2)))
    else:
        weights = np.maximum(weights, 12 * np.exp(-(((ticks - at) / 6) ** 2)))
weights[ticks > max(0.0, end - 25)] = np.maximum(weights[ticks > max(0.0, end - 25)], 8)
for at, *_, is_sq in hits + explosive_impacts:
    if is_sq:
        weights = np.maximum(weights, 28 * np.exp(-(((ticks - at) / 0.75) ** 2)))

clock = weights.cumsum()
duration, fps = 44, 15
clock *= duration / clock[-1]


def nearby(t):
    if t < jump:
        return []
    live = [locate(n, t) for n in names if life_at(n, t).death_position is None]
    if not live:
        return []
    close = []
    for n in opponents:
        if life_at(n, t).death_position is not None or t < tracks[n][0][0]:
            continue
        j = bisect.bisect_right(tracks[n], (t, math.inf))
        if t - tracks[n][max(0, j - 1)][0] > 60:
            continue
        pos = locate(n, t)
        distance = min(math.dist(pos, p) for p in live)
        if distance <= 175:
            close.append((distance, n, teams.get(n), pos))
    return sorted(close)[:6]


def camera(t, enemies):
    points = []
    for n in names:
        life = life_at(n, t)
        if life.death_position is None or life.since >= t - 3:
            points.append(locate(n, t))
    if not points:
        points = [locate(n, t) for n in names]
    x, y = np.mean(points, axis=0)[:2]
    spread = max(math.hypot(px - x, py - y) for px, py in points)
    speed = max(math.dist(locate(n, t), locate(n, max(life_at(n, t).since, t - 3))) for n in names)
    combat = any(abs(t - at) < 14 and kind != "LANDING" for at, kind, _ in notices[1:])
    for _, _, _, (ex, ey) in enemies:
        spread = max(spread, abs(ex - x) * 0.65, abs(ey - y))
    span = min(width * 1.6, max(145 if combat else 440, spread * 4.3, speed * 4))
    f = np.clip((t - jump) / max(1, min(12, (landing - jump) * 0.45)), 0, 1)
    # Centre first so the squad stays in view as the lens tightens.
    pan = 1 - (1 - f) ** 3
    return (
        x * pan + width / 2 * (1 - pan),
        y * pan + width / 2 * (1 - pan),
        math.log(span) * f + math.log(width * 1.63) * (1 - f),
    )


times = np.interp(np.arange(duration * fps) / fps, clock, ticks)
# Use playback time so tracers remain visible through accelerated sections.
hit_frames = [int(np.searchsorted(times, hit[0])) for hit in hits]
squad_impacts = sorted(
    [
        (int(np.searchsorted(times, h[0])), h[1], h[2], h[3], h[4], h[5])
        for h in hits + explosive_impacts
        if h[6]
    ],
    key=lambda item: item[0],
)
squad_impact_frames = [item[0] for item in squad_impacts]
throwable_frames = [int(np.searchsorted(times, th[0])) for th in throwables]
contacts = [nearby(t) for t in times]
cameras = gaussian_filter(
    np.array([camera(t, e) for t, e in zip(times, contacts)]),
    (5 * fps / 24, 0),
    mode="nearest",
)

base = Path("assets/maps") / match["name"]
detail = base.with_name(base.name + "-detail.jpg")
small_path = base.with_suffix(".jpg")
bg_source = Image.open(detail if detail.exists() else small_path)
if bg_source.width > 4096:
    bg_source.draft("RGB", (4096, 4096))
background = bg_source.convert("RGB")
if background.width > 4096:
    background = background.resize((4096, 4096), Image.Resampling.BILINEAR)
if detail.exists() and small_path.exists():
    small = Image.open(small_path).convert("RGB")
    if small.size != (1024, 1024):
        small = small.resize((1024, 1024), Image.Resampling.BILINEAR)
else:
    small = background.resize((1024, 1024), Image.Resampling.BILINEAR)

overview = Image.open(folder / "overview.png").crop((0, 0, 1024, 1024)).convert("RGB")
mini = overview.resize((270, 270), Image.Resampling.LANCZOS)
tint = Image.new("RGB", (900, 560), "#092436")


@lru_cache(None)
def font(size):
    path = (
        "C:/Windows/Fonts/arialbd.ttf"
        if sys.platform == "win32"
        else "DejaVuSans-Bold.ttf"
    )
    return ImageFont.truetype(path, size)


def text(draw, x, y, value, size=18, color=white, anchor="lm", stroke=0):
    draw.text(
        (x, y),
        str(value),
        font=font(size),
        fill=color,
        anchor=anchor,
        stroke_width=stroke,
        stroke_fill=ink,
    )


def hex_rgba(hex_color, alpha):
    h = hex_color.lstrip("#")
    return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16), alpha


def truncate_text(draw, value, max_width, size):
    if draw.textlength(value, font=font(size)) <= max_width:
        return value
    s = value
    while len(s) > 2 and draw.textlength(s + "...", font=font(size)) > max_width:
        s = s[:-1]
    return s + "..."


def draw_crate(g, px, py, flying=False):
    if flying:
        g.arc((px - 11, py - 24, px + 11, py - 8), 180, 360, fill=(243, 248, 252, 235), width=2)
        g.line((px - 10, py - 15, px - 4, py - 7), fill=(220, 232, 242, 200), width=1)
        g.line((px + 10, py - 15, px + 4, py - 7), fill=(220, 232, 242, 200), width=1)
        g.line((px, py - 16, px, py - 7), fill=(220, 232, 242, 200), width=1)
    g.rectangle((px - 7, py - 7, px + 7, py + 7), fill=(35, 118, 224, 245), outline=ink, width=2)
    g.rectangle((px - 6, py - 6, px + 6, py), fill=(224, 58, 62, 245))
    g.line((px - 6, py, px + 6, py), fill=white, width=1)
    g.line((px, py - 6, px, py + 6), fill=white, width=1)


def draw_throwables(g, index, project, scale):
    specs = {
        "smoke": (1.8, (188, 204, 214), (226, 236, 242), "SMOKE"),
        "frag": (0.85, (255, 102, 56), (255, 184, 72), "FRAG"),
        "molotov": (1.6, (255, 136, 36), (255, 200, 68), "MOLLY"),
        "flash": (0.65, (255, 255, 235), (255, 255, 255), "FLASH"),
        "bz": (1.6, (66, 152, 255), (140, 204, 255), "BZ"),
    }
    max_window = max(1, round(fps * 2.0))
    lo = bisect.bisect_left(throwable_frames, index - max_window)
    hi = bisect.bisect_right(throwable_frames, index)
    for j in range(lo, hi):
        _, _, kind, pos, confirmed = throwables[j]
        dur_s, fill_rgb, ring_rgb, tag = specs[kind]
        win = max(2, round(fps * dur_s))
        age = index - throwable_frames[j]
        if age < 0 or age > win:
            continue
        px, py = project(*pos)
        if not (-60 <= px < 960 and -60 <= py < 620):
            continue
        prog = age / win
        fade = 1.0 - prog * 0.85
        if not confirmed:
            text(g, px, py - 40, "THREW " + tag, 11, (*ring_rgb, int(235 * fade)), "mm", 2)
            continue
        if kind == "smoke":
            r = clamp(8.5 * scale * (0.45 + 0.55 * min(1.0, prog * 2.2)), 10, 44)
            g.ellipse(
                (px - r, py - r, px + r, py + r),
                fill=(*fill_rgb, int(92 * fade)),
                outline=(*ring_rgb, int(145 * fade)),
                width=2,
            )
            r2 = r * 0.65
            g.ellipse(
                (px - r2 + r * 0.2, py - r2 - r * 0.12, px + r2 + r * 0.2, py + r2 - r * 0.12),
                fill=(*ring_rgb, int(72 * fade)),
            )
        elif kind in ("frag", "flash"):
            r = clamp((10 if kind == "frag" else 9) * scale * (0.25 + 0.85 * prog), 10, 46)
            g.ellipse(
                (px - r, py - r, px + r, py + r),
                fill=(*fill_rgb, int(88 * fade)),
                outline=(*ring_rgb, int(225 * fade)),
                width=2,
            )
        else:
            r = clamp(6.5 * scale * (0.65 + 0.35 * min(1.0, prog * 2.0)), 8, 32)
            g.ellipse(
                (px - r, py - r, px + r, py + r),
                fill=(*fill_rgb, int(95 * fade)),
                outline=(*ring_rgb, int(210 * fade)),
                width=2,
            )
        if scale >= 1.5:
            text(g, px, py - r - 8, tag, 11, (*ring_rgb, int(235 * fade)), "mm", 2)


def draw_hits(g, index, project, show_banners=True):
    tracer_frames = max(3, round(fps * 0.45))
    banner_window = max(1, round(fps * 0.85))

    # 1) Subtle flying tracers for nearby non-squad gunfights in view.
    lo_hit = bisect.bisect_left(hit_frames, index - tracer_frames)
    hi_hit = bisect.bisect_right(hit_frames, index)
    for j in range(lo_hit, hi_hit):
        _, src, dst, start_pos, end_pos, _, is_sq = hits[j]
        if is_sq:
            continue
        sx, sy = project(*start_pos)
        ex, ey = project(*end_pos)
        if not (
            (-40 <= sx <= 940 and -40 <= sy <= 600)
            or (-40 <= ex <= 940 and -40 <= ey <= 600)
        ):
            continue
        if math.hypot(ex - sx, ey - sy) <= 4:
            continue
        p = min(1.0, (index - hit_frames[j] + 1) / tracer_frames)
        tail = max(0.0, p - 0.30)
        g.line(
            [
                (sx + (ex - sx) * tail, sy + (ey - sy) * tail),
                (sx + (ex - sx) * p, sy + (ey - sy) * p),
            ],
            fill=(255, 228, 160, 185),
            width=2,
        )

    # 2) Sleek animated tracers for squad gunfights.
    for j in range(lo_hit, hi_hit):
        _, src, dst, start_pos, end_pos, _, is_sq = hits[j]
        if not is_sq:
            continue
        color = colors[names.index(src)] if src in names else get_enemy_color(teams.get(src))
        raw_sx, raw_sy = project(*start_pos)
        raw_ex, raw_ey = project(*end_pos)

        def edge(px, py):
            ratio = max(1.0, abs(px - 450) / 436, abs(py - 280) / 266)
            return 450 + (px - 450) / ratio, 280 + (py - 280) / ratio

        sx, sy = edge(raw_sx, raw_sy)
        ex, ey = edge(raw_ex, raw_ey)
        offscreen = (sx, sy) != (raw_sx, raw_sy) or (ex, ey) != (raw_ex, raw_ey)
        length = math.hypot(ex - sx, ey - sy)
        if length <= 4:
            continue
        ux, uy = (ex - sx) / length, (ey - sy) / length
        pad = min(8.0, length * 0.12)
        travel = max(2.0, length - 2 * pad)
        p = min(1.0, (index - hit_frames[j] + 1) / tracer_frames)
        tail = max(0.0, p - 0.35)
        bolt_tail = max(0.0, p - 0.16)

        def along(frac):
            d = pad + travel * frac
            return sx + ux * d, sy + uy * d

        t0, t1 = along(tail), along(p)
        g.line([t0, t1], fill=hex_rgba(ink, 200), width=5)
        g.line([t0, t1], fill=hex_rgba(color, 210), width=2)
        b0, b1 = along(bolt_tail), along(p)
        g.line([b0, b1], fill=white, width=3)
        g.ellipse((b1[0] - 2.5, b1[1] - 2.5, b1[0] + 2.5, b1[1] + 2.5), fill=white)

        if p >= 0.8 and (ex, ey) == (raw_ex, raw_ey):
            ir = 5 + (1.0 - p) * 14
            g.ellipse((ex - ir, ey - ir, ex + ir, ey + ir), outline=hex_rgba(color, 210), width=2)

        if offscreen:
            tip_x, tip_y = sx + ux * (length - pad), sy + uy * (length - pad)
            asz = min(12.0, length * 0.3)
            g.polygon(
                [
                    (tip_x, tip_y),
                    (tip_x - ux * asz - uy * asz * 0.55, tip_y - uy * asz + ux * asz * 0.55),
                    (tip_x - ux * asz + uy * asz * 0.55, tip_y - uy * asz - ux * asz * 0.55),
                ],
                fill=color,
                outline=ink,
            )

    if not show_banners:
        return

    # 3) Top-right hit banner for squad combat (gun + explosive damage).
    active = {}
    lo_b = bisect.bisect_left(squad_impact_frames, index - banner_window)
    hi_b = bisect.bisect_right(squad_impact_frames, index)
    for j in range(lo_b, hi_b):
        hf, src, dst, _, _, wname = squad_impacts[j]
        active[(src, dst)] = (hf, wname)

    for row, ((src, dst), (_, wname)) in enumerate(
        sorted(active.items(), key=lambda item: -item[1][0])[:3]
    ):
        color = colors[names.index(src)] if src in names else get_enemy_color(teams.get(src))
        y0 = 20 + row * 34
        g.rounded_rectangle((496, y0 - 6, 886, y0 + 24), 6, fill=(7, 21, 32, 224))
        src_lbl = truncate_text(g, src, 128, 14)
        dst_lbl = truncate_text(g, dst, 128, 14)
        text(g, 508, y0 + 9, src_lbl, 14, color, "lm")
        text(g, 874, y0 + 9, dst_lbl, 14, white, "rm")
        left_edge = 508 + g.textlength(src_lbl, font=font(14)) + 8
        right_edge = 874 - g.textlength(dst_lbl, font=font(14)) - 8
        avail = right_edge - left_edge
        if avail >= 18:
            mid = (left_edge + right_edge) / 2
            if wname and avail >= 48:
                wlbl = truncate_text(g, wname, avail - 20, 12)
                ww = g.textlength(wlbl, font=font(12))
                wx = mid - (ww + 16) / 2
                text(g, wx, y0 + 9, wlbl, 12, grey, "lm")
                ax = wx + ww + 5
            else:
                ax = mid - 5
            g.line((ax, y0 + 9, ax + 10, y0 + 9), color, 2)
            g.polygon([(ax + 12, y0 + 9), (ax + 6, y0 + 5), (ax + 6, y0 + 13)], color)


def frame(index):
    s = index / fps
    final = s >= duration
    t = end if final else times[index]
    cx, cy, logspan = cameras[min(index, len(times) - 1)]
    zoom = min(1.0, max(0.0, (s - duration - 0.75) / 2.0))
    zoom = zoom * zoom * (3 - 2 * zoom)
    cx = (1 - zoom) * cx + zoom * width / 2
    cy = (1 - zoom) * cy + zoom * width / 2
    span = math.exp(logspan * (1 - zoom) + zoom * math.log(width * 1.63))
    scale = 900 / span
    img = Image.new("RGB", (1280, 720), ink)
    d = ImageDraw.Draw(img)

    def project(x, y):
        return round(450 + (x - cx) * scale), round(280 + (y - cy) * scale)

    def crop(image, x, y, length, fill=ink):
        k = image.width / length
        u, v = image.width / 2 + (cx - x) * k, image.height / 2 + (cy - y) * k
        return image.transform(
            (900, 560),
            Image.Transform.EXTENT,
            (
                u - 450 * k / scale,
                v - 280 * k / scale,
                u + 450 * k / scale,
                v + 280 * k / scale,
            ),
            Image.Resampling.BILINEAR,
            fillcolor=fill,
        )

    j = max(0, bisect.bisect_right(states, (t, math.inf)) - 1)
    _, phase, state = states[j]
    at = states[j][0]
    nt, _, nxt = states[min(j + 1, len(states) - 1)]
    f = min(1.0, max(0.0, (t - at) / max(0.01, nt - at)))

    radar = mini.copy()
    rings = ImageDraw.Draw(radar, "RGBA")

    def inset(x, y):
        return 962 + min(269, max(0, round(270 * x / width))), 82 + min(
            269, max(0, round(270 * y / width))
        )

    if zoom == 1.0:
        view = crop(overview, width / 2, width / 2, width)
    else:
        view = crop(
            background if span < width * 0.65 else small, width / 2, width / 2, width
        )
        view = Image.blend(view, tint, 0.23)

        def zone(data, key):
            p = data[key + "Position"]
            return np.array([p["x"], p["y"], data[key + "Radius"]]) / 100

        # Blue zone outside tint + crisp circle outline.
        sz_cur, sz_nxt = zone(state, "safetyZone"), zone(nxt, "safetyZone")
        bx, by, br = (
            sz_cur * (1 - f) + sz_nxt * f
            if (sz_cur[2] > 0 and sz_nxt[2] > 0)
            else sz_cur
        )
        if br > 0:
            bsx, bsy = project(bx, by)
            bsr = br * scale
            if not all(
                (vx - bsx) ** 2 + (vy - bsy) ** 2 < bsr * bsr
                for vx, vy in ((0, 0), (900, 0), (0, 560), (900, 560))
            ):
                mask = Image.new("L", (900, 560), 42)
                ImageDraw.Draw(mask).ellipse((bsx - bsr, bsy - bsr, bsx + bsr, bsy + bsr), fill=0)
                view.paste("#1b5fcc", (0, 0), mask)

        g = ImageDraw.Draw(view, "RGBA")

        if span > 800:
            for route in match["routes"]:
                angle = math.radians(route["angle"])
                rx, ry = project(*(route["start"][key] * width / 1024 for key in ("x", "y")))

                def along(k, rx=rx, ry=ry, angle=angle):
                    return rx + math.cos(angle) * k, ry + math.sin(angle) * k

                offset = round((450 - rx) * math.cos(angle) + (280 - ry) * math.sin(angle))
                for k in range(offset - offset % 21 - 630, offset + 630, 21):
                    g.line([along(k), along(k + 12)], white, 3)

        # Safe zone, Blue zone, Red zone, Black zone.
        wx, wy, wr = zone(state, "poisonGasWarning")
        for zx, zy, zr, col, lw in [
            (bx, by, br, "#4da6ff", 3),
            (wx, wy, wr, white, 3),
        ]:
            if zr > 0:
                rings.ellipse(
                    [
                        (270 * (zx - zr) / width, 270 * (zy - zr) / width),
                        (270 * (zx + zr) / width, 270 * (zy + zr) / width),
                    ],
                    outline=col,
                    width=2,
                )
                g.ellipse(
                    [project(zx - zr, zy - zr), project(zx + zr, zy + zr)],
                    outline=col,
                    width=lw,
                )

        for zkey, fill_c, out_c in [
            ("redZone", (230, 55, 55, 55), (255, 90, 90, 190)),
            ("blackZone", (150, 50, 220, 60), (195, 105, 255, 195)),
        ]:
            if state.get(zkey + "Position") and (state.get(zkey + "Radius") or 0) > 0:
                zx, zy, zr = zone(state, zkey)
                rings.ellipse(
                    [
                        (270 * (zx - zr) / width, 270 * (zy - zr) / width),
                        (270 * (zx + zr) / width, 270 * (zy + zr) / width),
                    ],
                    fill=fill_c,
                    outline=out_c,
                    width=1,
                )
                g.ellipse(
                    [project(zx - zr, zy - zr), project(zx + zr, zy + zr)],
                    fill=fill_c,
                    outline=out_c,
                    width=2,
                )

        # Care packages (spawn parachute -> landed crate).
        for crate in crates:
            if crate["spawn"] <= t:
                cpx, cpy = project(*crate["pos"])
                flying = t < crate["land"]
                if -30 <= cpx < 930 and -30 <= cpy < 590:
                    draw_crate(g, cpx, cpy, flying=flying)
                mx = min(268, max(1, round(270 * crate["pos"][0] / width)))
                my = min(268, max(1, round(270 * crate["pos"][1] / width)))
                rings.rectangle(
                    (mx - 3, my - 3, mx + 3, my + 3),
                    fill=(255, 211, 117, 230) if flying else (224, 58, 62, 230),
                    outline=ink,
                )

        cqb_visible = zoom <= 0.35
        close_list = [] if final else contacts[index]
        close_names = {who for _, who, _, _ in close_list}

        # Whole-lobby living & dead opponent dots.
        if t >= jump and cqb_visible:
            for who in life_log:
                dead_pos = life_at(who, t).death_position
                if who in names or dead_pos is None or dead_pos[0] < 0:
                    continue
                px, py = project(*dead_pos)
                if 0 <= px < 900 and 0 <= py < 560:
                    g.ellipse(
                        (px - 3.5, py - 3.5, px + 3.5, py + 3.5),
                        fill=(148, 56, 68, 210),
                        outline=(7, 21, 32, 220),
                        width=1,
                    )

            for opp in opponents:
                if life_at(opp, t).death_position is not None or not tracks[opp] or t < tracks[opp][0][0]:
                    continue
                ox, oy = locate(opp, t)
                mx = min(269, max(0, round(270 * ox / width)))
                my = min(269, max(0, round(270 * oy / width)))
                rings.ellipse((mx - 1.5, my - 1.5, mx + 1.5, my + 1.5), fill=(220, 232, 242, 220))
                if opp in close_names:
                    continue
                px, py = project(ox, oy)
                if 0 <= px < 900 and 0 <= py < 560:
                    ohp, odbno, _ = player_vitals(opp, t)
                    r = 5
                    g.ellipse((px - r, py - r, px + r, py + r), fill=(20, 32, 42, 225))
                    frac = 1.0 if odbno else min(1.0, max(0.0, ohp / 100.0))
                    if frac > 0:
                        g.pieslice(
                            (px - r, py - r, px + r, py + r),
                            -90,
                            -90 + 360 * frac,
                            fill=knock_yellow if odbno else white,
                        )
                    g.ellipse((px - r, py - r, px + r, py + r), outline=ink, width=1)

        # Throwables.
        if cqb_visible:
            draw_throwables(g, index, project, scale)

        # Squad trails, dots, HP pies, knocked/vehicle indicators & collision-free labels.
        occupied = []
        if cqb_visible:
            occupied.append((10, 10, 102, 46))  # N UP badge
            for _, _, _, (ex, ey) in close_list:
                epx, epy = project(ex, ey)
                if -20 <= epx < 920 and -20 <= epy < 580:
                    occupied.append((epx - 13, epy - 13, epx + 13, epy + 13))
        squad_dots = []
        for i, n in enumerate(names):
            color = colors[i]
            x, y = locate(n, t)
            hp, dbno, dead = player_vitals(n, t)
            px, py = project(x, y)
            since = max(
                t - 45, life_at(n, t).since, landings[n] if n in landings and t >= landings[n] else 0
            )
            trail = [project(a, b) for tt, a, b in tracks[n] if since <= tt <= t]
            if trail and not dead:
                for stroke_c, weight in [(ink, 6), (color, 3)]:
                    g.line(trail + [(px, py)], stroke_c, weight)

            if dead:
                dpx, dpy = px, py
                if cqb_visible and 0 <= dpx < 900 and 0 <= dpy < 560:
                    g.ellipse(
                        (dpx - 7, dpy - 7, dpx + 7, dpy + 7),
                        fill=hex_rgba(ink, 195),
                        outline=hex_rgba(color, 180),
                        width=2,
                    )
                    g.line((dpx - 4, dpy - 4, dpx + 4, dpy + 4), color, 2)
                    g.line((dpx - 4, dpy + 4, dpx + 4, dpy - 4), color, 2)
                occupied.append((dpx - 10, dpy - 10, dpx + 10, dpy + 10))
            else:
                squad_dots.append((i, n, color, px, py, hp, dbno))
                occupied.append((px - 13, py - 13, px + 13, py + 13))

        for i, n, color, px, py, hp, dbno in squad_dots:
            dot_r = 10 if span < 600 else 8
            if dbno:
                pulse_r = dot_r + 4 + (index % 4)
                g.ellipse(
                    (px - pulse_r, py - pulse_r, px + pulse_r, py + pulse_r),
                    outline=hex_rgba(knock_yellow, 180),
                    width=2,
                )
            g.ellipse(
                (px - dot_r, py - dot_r, px + dot_r, py + dot_r),
                fill=(18, 30, 42, 235),
            )
            if dbno:
                g.ellipse(
                    (px - dot_r, py - dot_r, px + dot_r, py + dot_r),
                    fill=knock_yellow,
                )
            else:
                frac = min(1.0, max(0.0, hp / 100.0))
                if frac > 0:
                    g.pieslice(
                        (px - dot_r, py - dot_r, px + dot_r, py + dot_r),
                        -90,
                        -90 + 360 * frac,
                        fill=color,
                    )
            g.ellipse(
                (px - dot_r, py - dot_r, px + dot_r, py + dot_r),
                outline=ink,
                width=2,
            )
            g.ellipse(
                (px - dot_r + 1, py - dot_r + 1, px + dot_r - 1, py + dot_r - 1),
                outline=knock_yellow if dbno else color,
                width=1,
            )

            riding, _ = in_vehicle(n, t)
            if riding and cqb_visible:
                g.rounded_rectangle(
                    (px + dot_r + 2, py - 8, px + dot_r + 18, py + 8),
                    4,
                    fill=(7, 21, 32, 225),
                    outline=color,
                    width=1,
                )
                text(g, px + dot_r + 10, py, "V", 11, color, "mm")

            # Collision-avoidant squad label.
            tw = g.textlength(n, font=font(16))
            th = 18
            candidates = [
                (px, py - 24),
                (px, py + 24),
                (px + tw / 2 + 18, py),
                (px - tw / 2 - 18, py),
                (px + tw / 2 + 16, py - 22),
                (px - tw / 2 - 16, py - 22),
                (px + tw / 2 + 16, py + 22),
                (px - tw / 2 - 16, py + 22),
            ]
            best = None
            for cand_x, cand_y in candidates:
                lx = clamp(cand_x, tw / 2 + 10, 890 - tw / 2)
                ly = clamp(cand_y, th / 2 + 10, 550 - th / 2)
                box = (lx - tw / 2, ly - th / 2, lx + tw / 2, ly + th / 2)
                overlap = any(boxes_overlap(box, ob, 4) for ob in occupied)
                score = (1 if overlap else 0, math.hypot(lx - px, ly - py))
                if best is None or score < best[0]:
                    best = (score, lx, ly, box)
            _, lx, ly, box = best
            occupied.append(box)
            if math.hypot(lx - px, ly - py) > 26:
                g.line((px, py, lx, ly), color, 2)
            text(g, lx, ly, n, 16, knock_yellow if dbno else color, "mm", 3)

        # Nearby enemies with team colors, HP/DBNO state, vehicle badge, and non-overlapping callouts.
        if cqb_visible and close_list:
            for distance, who, tid, (ex, ey) in close_list:
                px, py = project(ex, ey)
                if not (0 <= px < 900 and 0 <= py < 560):
                    continue
                ehp, edbno, _ = player_vitals(who, t)
                ecolor = knock_yellow if edbno else get_enemy_color(tid)
                eriding, _ = in_vehicle(who, t)
                lbl = f"{who} [K] {round(distance)}m" if edbno else f"{who}  {round(distance)}m"
                tw = g.textlength(lbl, font=font(15))
                th = 18

                side = -1 if px < 450 else 1
                if px < 330 or px > 570:
                    side *= -1
                tx = clamp(px + side * 96, 12 + (0 if side > 0 else tw), 888 - (tw if side > 0 else 0))
                cand_ys = sorted(range(54, 520, 28), key=lambda ky: abs(ky - py))
                ty = py
                for ky in cand_ys:
                    box = (
                        (tx + 4, ky - th / 2, tx + 6 + tw, ky + th / 2)
                        if side > 0
                        else (tx - 6 - tw, ky - th / 2, tx - 4, ky + th / 2)
                    )
                    if not any(boxes_overlap(box, ob, 4) for ob in occupied):
                        ty = ky
                        occupied.append(box)
                        break

                for lc, lw in [(ink, 4), (ecolor, 2)]:
                    g.line((px, py, tx, ty), lc, lw)

                if edbno:
                    pr = 12 + (index % 3)
                    g.ellipse(
                        (px - pr, py - pr, px + pr, py + pr),
                        outline=hex_rgba(knock_yellow, 185),
                        width=2,
                    )
                r = 9
                g.ellipse((px - r, py - r, px + r, py + r), fill=(20, 32, 42, 235))
                frac = 1.0 if edbno else min(1.0, max(0.0, ehp / 100.0))
                if frac > 0:
                    g.pieslice(
                        (px - r, py - r, px + r, py + r),
                        -90,
                        -90 + 360 * frac,
                        fill=ecolor,
                    )
                g.ellipse((px - r, py - r, px + r, py + r), outline=ink, width=2)
                if eriding:
                    g.rounded_rectangle(
                        (px + r + 2, py - 7, px + r + 17, py + 7),
                        3,
                        fill=(7, 21, 32, 225),
                        outline=ecolor,
                        width=1,
                    )
                    text(g, px + r + 9, py, "V", 10, ecolor, "mm")

                text(
                    g,
                    tx + side * 5,
                    ty,
                    lbl,
                    15,
                    ecolor,
                    "lm" if side > 0 else "rm",
                    3,
                )

        # Compact event markers (DROP, KNOCK, KILL, REVIVE, OUT) without 90px diagonal stems.
        if cqb_visible:
            for when, (mx, my), label, color in markers:
                if when <= t < when + 4.0:
                    mpx, mpy = project(mx, my)
                    if not (0 <= mpx < 900 and 0 <= mpy < 560):
                        continue
                    g.polygon(
                        [(mpx, mpy - 8), (mpx + 8, mpy), (mpx, mpy + 8), (mpx - 8, mpy)],
                        fill=color,
                        outline=ink,
                    )
                    pw = g.textlength(label, font=font(12)) + 12
                    lx = clamp(mpx, pw / 2 + 6, 894 - pw / 2)
                    ly = clamp(mpy - 22, 16, 540)
                    g.rounded_rectangle(
                        (lx - pw / 2, ly - 9, lx + pw / 2, ly + 9),
                        5,
                        fill=(7, 21, 32, 228),
                        outline=color,
                        width=1,
                    )
                    text(g, lx, ly, label, 12, color, "mm")

        # Tracers & top-right squad hit banners.
        draw_hits(g, index, project, show_banners=cqb_visible)

        # Scale bar & compact N UP badge.
        step = next(
            m
            for m in [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]
            if m * scale >= 60
        )
        g.line((18, 537, 18 + step * scale, 537), white, 3)
        text(g, 18, 518, f"{step} m", 15, white, "lm", 2)
        if cqb_visible:
            g.rounded_rectangle((14, 14, 96, 42), 6, fill=(7, 21, 32, 215))
            g.polygon([(29, 21), (23, 34), (35, 34)], fill=gold)
            text(g, 43, 28, "N UP", 13, grey, "lm")

        # Smooth crossfade into the overview image at the end.
        if zoom > 0.65:
            alpha = (zoom - 0.65) / 0.35
            alpha = alpha * alpha * (3 - 2 * alpha)
            ov_view = crop(overview, width / 2, width / 2, width)
            view = Image.blend(view, ov_view, alpha)

    img.paste(view, (20, 72))

    # Squad dots on the minimap (after overview zoom is handled, draw squad dots cleanly on radar).
    if zoom < 1.0:
        for i, n in enumerate(names):
            color = colors[i]
            _, _, dead = player_vitals(n, t)
            x, y = locate(n, t)
            mx = min(269, max(0, round(270 * x / width)))
            my = min(269, max(0, round(270 * y / width)))
            if dead:
                rings.line((mx - 3, my - 3, mx + 3, my + 3), color, 2)
                rings.line((mx - 3, my + 3, mx + 3, my - 3), color, 2)
            else:
                rings.ellipse((mx - 4, my - 4, mx + 4, my + 4), fill=color, outline=ink)

    img.paste(radar, (962, 82))

    if span < width and zoom < 1.0:
        d.rectangle(
            [
                inset(cx - span / 2, cy - 280 / scale),
                inset(cx + span / 2, cy + 280 / scale),
            ],
            outline=gold,
            width=2,
        )

    # Sidebar: adaptive 1-4 squadmates with live HP, KNOCKED/OUT state, vehicle & loadout strip.
    kills = 0
    row_h = min(102, 250 // len(names))
    compact = len(names) >= 3
    for i, n in enumerate(names):
        color = colors[i]
        hp, dbno, dead = player_vitals(n, t)
        k = sum(kk for tt, kk, _ in stats[n] if tt <= t)
        damage = sum(aa for tt, _, aa in stats[n] if tt <= t)
        kills += k
        row = 402 + i * row_h

        name_sz = 15 if compact else 17
        meta_sz = 12 if compact else 13
        y1 = row + (8 if compact else 10)
        y_bar = row + (21 if compact else 25)
        bar_h = 4 if compact else 5
        y2 = row + (36 if compact else 44)
        y3 = row + (51 if compact else 64)

        riding, _ = in_vehicle(n, t)
        name_lbl = truncate_text(d, n, 185 if (riding and not dead) else 220, name_sz)
        text(d, 946, y1, name_lbl, name_sz, out_red if dead else (knock_yellow if dbno else color))
        if riding and not dead:
            nw = d.textlength(name_lbl, font=font(name_sz))
            bx0 = 946 + nw + 8
            d.rounded_rectangle((bx0, y1 - 8, bx0 + 36, y1 + 8), 4, fill="#143044", outline=color, width=1)
            text(d, bx0 + 18, y1, "CAR", 10, color, "mm")

        if dead:
            status_txt, status_col = "OUT", out_red
        elif dbno:
            status_txt, status_col = "KNOCKED", knock_yellow
        else:
            status_txt = f"{round(hp)} HP"
            status_col = white if hp >= 35 else "#ff9b85"
        text(d, 1250, y1, status_txt, name_sz - 1, status_col, "rm")

        d.rectangle((946, y_bar, 1250, y_bar + bar_h), "#263c4c")
        if not dead:
            bar_w = 3.04 * (100 if dbno else min(100, max(0, hp)))
            if bar_w > 0:
                d.rectangle(
                    (946, y_bar, 946 + bar_w, y_bar + bar_h),
                    knock_yellow if dbno else color,
                )

        text(
            d,
            946,
            y2,
            f"{k} {'KILL' if k == 1 else 'KILLS'}  /  {round(damage)} DMG",
            meta_sz,
            grey,
        )

        weapons, helmet_lvl, vest_lvl = get_loadout(n, t)
        tier_colors = {1: "#7d94a6", 2: "#59b6ff", 3: gold}
        rx = 1250
        for prefix, lvl in [("V", vest_lvl), ("H", helmet_lvl)]:
            if lvl > 0:
                badge_col = tier_colors.get(lvl, grey)
                d.rounded_rectangle((rx - 26, y2 - 8, rx, y2 + 8), 4, fill="#112737", outline=badge_col, width=1)
                text(d, rx - 13, y2, f"{prefix}{lvl}", 10, badge_col, "mm")
                rx -= 30

        w_text = "  /  ".join(wn for _, wn in weapons) if weapons else ("--" if t < landing else "Unarmed")
        w_col = "#d4e3ee" if weapons else "#546c7d"
        text(d, 946, y3, truncate_text(d, w_text, 300, meta_sz), meta_sz, w_col)

        if i < len(names) - 1:
            d.line((946, row + row_h - 3, 1250, row + row_h - 3), "#122736", 1)

    # Top header & bottom ticker + progress bar with event ticks.
    text(d, 20, 36, match["name"].upper(), 31)
    text(
        d,
        255,
        36,
        match["mode"].upper().replace("-", " ") + "    /    SQUAD REPLAY",
        17,
        grey,
    )
    text(d, 918, 36, f"{int(t) // 60:02d}:{int(t) % 60:02d}", 29, gold, "rm")
    text(d, 1097, 36, "MATCH OVERVIEW", 17, grey, "mm")
    text(d, 946, 376, f"PHASE  {phase}", 16, grey)
    text(d, 1250, 376, str(state["numAlivePlayers"]) + " ALIVE", 16, white, "rm")

    last, tag, note = max(item for item in notices if item[0] <= t)
    if final:
        tag, note = "RESULT", "Final placement  #" + str(match.get("rank", "?"))
    elif jump <= t < landing:
        tag, note = "JUMP", "Squad descending"
    elif t - last > 18 and tag != "FLIGHT":
        tag, note = "MOVEMENT", "Following the squad"
    text(d, 20, 672, tag, 19, gold)
    text(d, 192, 672, truncate_text(d, note, 840, 21), 21)
    text(
        d,
        1250,
        670,
        f"SQUAD   /   {kills} KILL" + ("S" if kills != 1 else ""),
        19,
        white,
        "rm",
    )

    d.rectangle((20, 703, 1260, 708), "#28404f")
    d.rectangle((20, 703, 20 + 1240 * min(1.0, t / end), 708), gold)
    mark_colors = {
        "KILL": "#bbff75",
        "KNOCK": knock_yellow,
        "REVIVE": "#79ffd0",
        "OUT": out_red,
    }
    for mt, mkind in timeline_marks:
        mx = round(20 + 1240 * clamp(mt / end, 0.0, 1.0))
        mc = mark_colors.get(mkind, white)
        d.line((mx, 697, mx, 711), mc, 2)
        if mkind == "OUT":
            d.rectangle((mx - 2, 694, mx + 2, 697), mc)

    return img


if __name__ == "__main__":
    cmd = [
        "ffmpeg",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        "1280x720",
        "-r",
        str(fps),
        "-i",
        "-",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "superfast",
        "-threads",
        "1",
        "-crf",
        "24",
        "-maxrate",
        "950k",
        "-bufsize",
        "1800k",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        str(folder / "replay.mp4"),
    ]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE) as process:
        for i in range((duration + 5) * fps):
            process.stdin.write(frame(i).tobytes())
    sys.exit(process.returncode)
