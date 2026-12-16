"""Render a squad replay from the bot's overview and PUBG telemetry."""

import bisect
import json
import math
import os
import subprocess
import sys
from collections import defaultdict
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
ink, white, grey, gold = "#071520", "#f3f8fc", "#a4bbcb", "#ffd375"
colors = ["#39ebff", "#ff89de", "#ffb443", "#aaff60"]
tracks, stats = defaultdict(list), defaultdict(list)
teams, eliminated, jumps = {}, {}, []
enemy_color = "#ff806c"
hits = []
deaths, landings, markers, states, cloud = {}, {}, [], [], []
notices = [(0, "FLIGHT", "Approach to " + match["name"])]


def seconds(event):
    return datetime.fromisoformat(event["_D"]).timestamp()


def position(actor):
    p = actor["location"]
    return p["x"] / 100, p["y"] / 100


start = seconds(next(e for e in events if e["_T"] == "LogMatchStart"))
for event in events:
    t = seconds(event) - start
    if t < 0:
        continue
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
    if typ in ("LogPlayerKill", "LogPlayerKillV2"):
        eliminated[dst] = t
    if typ == "LogGameStatePeriodic":
        states.append((t, int(event["common"]["isGame"]), event["gameState"]))
    if typ == "LogParachuteLanding" and n not in landings:
        landings[n] = t
        if n in names:
            notices.append((t, "LANDING", n + " landed"))
            markers.append((t, position(c), "DROP", colors[names.index(n)]))
    if typ == "LogCarePackageLand" and (event.get("itemPackage") or {}).get("location"):
        markers.append((t, position(event["itemPackage"]), "CRATE", gold))
    if (
        typ in ("LogPlayerPosition", "LogItemPickup", "LogItemEquip", "LogHeal")
        and n in landings
        and c.get("location")
    ):
        x, y = position(c)
        z = c["location"]["z"] / 100
        if 0 < x < width and 0 < y < width and -5 < z < 400:
            cloud.append((x, y, z))
    if typ == "LogPlayerTakeDamage" and src in names and dst not in names:
        stats[src].append((t, 0, event.get("damage", 0)))
    # Attack events have no target. Only draw confirmed gun damage.
    if (
        typ == "LogPlayerTakeDamage"
        and event.get("damageTypeCategory") == "Damage_Gun"
        and event.get("damage", 0) > 0
        and src
        and dst
        and src != dst
        and (src in names or dst in names)
        and a.get("location")
        and v.get("location")
    ):
        hits.append((t, src, dst, position(a), position(v)))
    for actor in (c, a, v):
        who = actor.get("name")
        if who and actor.get("location") and who not in deaths and t >= 10:
            if actor.get("teamId") is not None:
                teams[who] = actor["teamId"]
            x, y = position(actor)
            if 0 < x < width and 0 < y < width:
                tracks[who].append((t, x, y, actor.get("health", 100)))
    if typ in (
        "LogPlayerKillV2",
        "LogPlayerKill",
        "LogPlayerMakeGroggy",
        "LogPlayerRevive",
    ) and (src in names or dst in names):
        label, verb, color = {
            "LogPlayerRevive": ("REVIVE", "revived", "#79ffd0"),
            "LogPlayerMakeGroggy": ("KNOCK", "knocked", gold),
        }.get(typ, ("KILL", "eliminated", "#bbff75"))
        if label == "KILL":
            if dst in names:
                deaths[dst] = t
                label, color = "OUT", "#ff7269"
            elif src in names:
                stats[src].append((t, 1, 0))
        notices.append((t, label, f"{src or 'Environment'} {verb} {dst}"))
        if v.get("location"):
            markers.append((t, position(v), label, color))
    if len(deaths) == len(names):
        break

if not states or any(not tracks[n] for n in names):
    raise ValueError("Incomplete replay telemetry")
for track in tracks.values():
    track.sort()
end = max(deaths.get(n, tracks[n][-1][0]) for n in names)
notices.sort()
landing = min(landings.get(n, end) for n in names)
jump = min(jumps, default=landing * 0.55)
squad = {teams[n] for n in names if n in teams}
opponents = [n for n in tracks if n not in names and teams.get(n) not in squad]
# Slow down near significant events and the last engagement.
ticks = np.arange(0, end, 0.025)
weights = np.ones_like(ticks)
for t, _, _ in notices:
    weights = np.maximum(weights, 12 * np.exp(-(((ticks - t) / 7) ** 2)))
weights[ticks < landing] = 1.8
weights[ticks < jump] = 1.35
weights[ticks > end - 30] = 10
for at, *_ in hits:
    weights = np.maximum(weights, 36 * np.exp(-(((ticks - at) / 0.8) ** 2)))
clock = weights.cumsum()
duration, fps = 44, 15
clock *= duration / clock[-1]


def locate(n, t):
    track = tracks[n]
    j = bisect.bisect_right(track, (t, math.inf))
    a, b = track[max(0, j - 1)], track[min(j, len(track) - 1)]
    f = min(1, max(0, (t - a[0]) / max(0.001, b[0] - a[0])))
    return a[1] + f * (b[1] - a[1]), a[2] + f * (b[2] - a[2]), a[3]


def nearby(t):
    if t < jump:
        return []
    live = [locate(n, t)[:2] for n in names if t < deaths.get(n, math.inf)]
    close = []
    for n in opponents:
        if t >= eliminated.get(n, math.inf) or t < tracks[n][0][0]:
            continue
        j = bisect.bisect_right(tracks[n], (t, math.inf))
        if t - tracks[n][j - 1][0] > 12:
            continue
        pos = locate(n, t)[:2]
        distance = min((math.dist(pos, p) for p in live), default=math.inf)
        if distance <= 150:
            close.append((distance, n, pos))
    return sorted(close)[:6]


def camera(t, enemies):
    points = [locate(n, t) for n in names if deaths.get(n, end) >= t - 3]
    x, y = np.mean(points, axis=0)[:2]
    spread = max(math.hypot(px - x, py - y) for px, py, _ in points)
    speed = max(math.dist(locate(n, t)[:2], locate(n, t - 3)[:2]) for n in names)
    combat = any(abs(t - at) < 14 and kind != "LANDING" for at, kind, _ in notices[1:])
    for _, _, (ex, ey) in enemies:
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
# Use playback time so single hits remain visible through accelerated sections.
hit_frames = [int(np.searchsorted(times, hit[0])) for hit in hits]
contacts = [nearby(t) for t in times]
cameras = gaussian_filter(
    np.array([camera(t, e) for t, e in zip(times, contacts)]),
    (5 * fps / 24, 0),
    mode="nearest",
)
base = Path("assets/maps") / match["name"]
detail = base.with_name(base.name + "-detail.jpg")
bg_source = Image.open(detail if detail.exists() else base.with_suffix(".jpg"))
if bg_source.width > 4096:
    bg_source.draft("RGB", (4096, 4096))
background = bg_source.convert("RGB")
if background.width > 4096:
    background = background.resize((4096, 4096), Image.Resampling.BILINEAR)
overview = Image.open(folder / "overview.png").crop((0, 0, 1024, 1024)).convert("RGB")
mini = overview.resize((270, 270), Image.Resampling.LANCZOS)
small = background.resize((1024, 1024), Image.Resampling.BILINEAR)
tint = Image.new("RGB", (900, 560), "#092436")


# Estimate contours only near observed heights. Buildings can influence samples.
def relief(x, y, span, interval):
    sums = np.zeros((640, 640))
    counts = np.zeros_like(sums)
    for px, py, z in cloud:
        i, j = int(320 + (px - x) * 640 / span), int(320 + (py - y) * 640 / span)
        if 0 <= i < 640 and 0 <= j < 640:
            sums[j, i] += z
            counts[j, i] += 1
    density = gaussian_filter(counts, 10)
    heights = gaussian_filter(sums, 10) / np.maximum(0.00001, density)
    dy, dx = np.gradient(np.floor(heights / interval))
    mask = (np.abs(dx) + np.abs(dy) > 0) & (density > 0.0003)
    return Image.fromarray(np.uint8(mask) * 56), x, y, span


wide = relief(width / 2, width / 2, width, 10)
local = relief(*cameras[-1][:2], 1050, 1)
fine = relief(*cameras[-1][:2], 270, 1)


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


def draw_hits(g, index, project):
    active = {}
    hit_window = max(1, round(fps * 0.75))
    pulse_frames = max(1, round(fps * 0.25))
    for j in range(
        bisect.bisect_right(hit_frames, index - hit_window),
        bisect.bisect_right(hit_frames, index),
    ):
        _, src, dst, start_pos, end_pos = hits[j]
        active[src, dst] = (hit_frames[j], start_pos, end_pos)
    for row, ((src, dst), (first, start_pos, end_pos)) in enumerate(
        sorted(active.items(), key=lambda item: -item[1][0])
    ):
        color = colors[names.index(src)] if src in names else enemy_color
        x, y = project(*start_pos)
        ex, ey = project(*end_pos)

        # Preserve the arrowhead when a distant shooter or target is off screen.
        def edge(px, py):
            ratio = max(1, abs(px - 450) / 436, abs(py - 280) / 266)
            return 450 + (px - 450) / ratio, 280 + (py - 280) / ratio

        x, y = edge(x, y)
        ex, ey = edge(ex, ey)
        length = math.hypot(ex - x, ey - y)
        if length > 4:
            ux, uy = (ex - x) / length, (ey - y) / length
            offset = 5 if (dst, src) in active else 0

            def point(distance, side=0, ux=ux, uy=uy, x=x, y=y, offset=offset):
                return x + ux * distance - uy * (
                    side + offset
                ), y + uy * distance + ux * (side + offset)

            pad = min(10, length * 0.15)
            tip = length - pad
            size = min(15, length * 0.36)
            for stroke, weight in [(ink, 8), (color, 4)]:
                g.line([point(pad), point(tip)], stroke, weight)
            g.polygon(
                [
                    point(tip),
                    point(tip - size, size * 0.58),
                    point(tip - size, -size * 0.58),
                ],
                color,
                ink,
            )
            pulse = point(pad + (tip - pad) * min(1, (index - first) / pulse_frames))
            g.ellipse((pulse[0] - 3, pulse[1] - 3, pulse[0] + 3, pulse[1] + 3), white)
        y0 = 22 + row * 34
        g.rounded_rectangle((510, y0 - 6, 885, y0 + 24), 6, fill=ink)
        text(g, 522, y0 + 9, src, 16, color)
        g.line((686, y0 + 9, 714, y0 + 9), color, 3)
        g.polygon([(716, y0 + 9), (706, y0 + 3), (706, y0 + 15)], color)
        text(g, 728, y0 + 9, dst, 16, white)


def frame(index):
    s = index / fps
    final = s >= duration
    t = end if final else times[index]
    cx, cy, logspan = cameras[min(index, len(times) - 1)]
    zoom = min(1, max(0, (s - duration - 0.75) / 2))
    zoom = zoom * zoom * (3 - 2 * zoom)
    cx, cy = (1 - zoom) * cx + zoom * width / 2, (1 - zoom) * cy + zoom * width / 2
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

    view = crop(
        background if span < width * 0.65 else small, width / 2, width / 2, width
    )
    view = Image.blend(view, tint, 0.23)
    layer, u, v, length = wide
    for detail_layer in (local, fine):
        if (
            span < detail_layer[3] * 0.9
            and math.hypot(cx - detail_layer[1], cy - detail_layer[2])
            < detail_layer[3] * 0.35
        ):
            layer, u, v, length = detail_layer
    view.paste("#ffefd0", (0, 0, 900, 560), crop(layer, u, v, length, 0))
    if zoom == 1:
        view = crop(overview, width / 2, width / 2, width)
    g = ImageDraw.Draw(view)
    j = max(0, bisect.bisect_right(states, (t, math.inf)) - 1)
    at, phase, state = states[j]
    nt, _, nxt = states[min(j + 1, len(states) - 1)]
    f = min(1, max(0, (t - at) / max(0.01, nt - at)))
    if span > 800 and zoom < 1:
        for route in match["routes"]:
            angle = math.radians(route["angle"])
            x, y = project(*(route["start"][key] * width / 1024 for key in ("x", "y")))

            def along(k, x=x, y=y, angle=angle):
                return x + math.cos(angle) * k, y + math.sin(angle) * k

            offset = round((450 - x) * math.cos(angle) + (280 - y) * math.sin(angle))
            for k in range(offset - offset % 21 - 630, offset + 630, 21):
                g.line([along(k), along(k + 12)], white, 3)
    radar = mini.copy()
    rings = ImageDraw.Draw(radar)
    for key, color in [("poisonGasWarning", white), ("safetyZone", "#60adff")]:

        def zone(data, key=key):
            p = data[key + "Position"]
            return np.array([p["x"], p["y"], data[key + "Radius"]]) / 100

        x, y, radius = (
            zone(state) if color == white else zone(state) * (1 - f) + zone(nxt) * f
        )
        if radius > 0 and zoom < 1:
            rings.ellipse(
                [
                    (270 * (x - radius) / width, 270 * (y - radius) / width),
                    (270 * (x + radius) / width, 270 * (y + radius) / width),
                ],
                outline=color,
                width=2,
            )
            g.ellipse(
                [project(x - radius, y - radius), project(x + radius, y + radius)],
                outline=color,
                width=3,
            )
    if zoom < 1:
        for when, (x, y), label, color in markers:
            if when <= t and (t - when < 5 or label == "CRATE"):
                px, py = project(x, y)
                g.rectangle((px - 6, py - 6, px + 6, py + 6), color, ink, 2)
                g.line((px + 6, py, px + 90, py - 58), color, 2)
                text(g, px + 94, py - 58, label, 15, color, "lm", 2)
    img.paste(radar, (962, 82))

    def inset(x, y):
        return 962 + min(269, max(0, round(270 * x / width))), 82 + min(
            269, max(0, round(270 * y / width))
        )

    if span < width:
        d.rectangle(
            [
                inset(cx - span / 2, cy - 280 / scale),
                inset(cx + span / 2, cy + 280 / scale),
            ],
            outline=gold,
            width=2,
        )
    kills = 0
    for i, n in enumerate(names):
        color = colors[i]
        x, y, hp = locate(n, t)
        dead = t >= deaths.get(n, math.inf)
        px, py = project(x, y)
        if zoom < 1:
            since = max(
                t - 45, landings[n] if n in landings and t >= landings[n] else 0
            )
            trail = [project(a, b) for tt, a, b, _ in tracks[n] if since <= tt <= t]
            if trail:
                for stroke, weight in [(ink, 6), (color, 3)]:
                    g.line(trail + [(px, py)], stroke, weight)
            if not dead:
                g.ellipse((px - 9, py - 9, px + 9, py + 9), color, ink, 3)
                side = 1 if i % 2 else -1
                dy = side * (38 + 32 * (i // 2))
                if len(names) == 2:
                    other_y = project(*locate(names[1 - i], t)[:2])[1]
                    if abs(py - other_y) < 100:
                        dy += (other_y - py) / 2
                g.line((px, py, px, py + dy), color, 2)
                text(g, px, py + dy, n, 18, color, "mm", 3)
            mx, my = inset(x, y)
            d.ellipse((mx - 4, my - 4, mx + 4, my + 4), color, ink)
        k = sum(k for tt, k, _ in stats[n] if tt <= t)
        damage = sum(a for tt, _, a in stats[n] if tt <= t)
        kills += k
        row = 424 + i * min(98, 222 // len(names))
        text(d, 946, row, n, 18, color)
        text(d, 1250, row, "OUT" if dead else f"{round(hp)} HP", 17, white, "rm")
        d.rectangle((946, row + 14, 1250, row + 19), "#263c4c")
        if not dead and hp > 0:
            d.rectangle((946, row + 14, 946 + 3.04 * min(hp, 100), row + 19), color)
        text(
            d,
            946,
            row + 34,
            f"{k} {'KILL' if k == 1 else 'KILLS'}    /    {round(damage)} DMG",
            14,
            grey,
        )
    if not final and contacts[index]:
        # Keep name tags clear of the squad even when players share a building.
        occupied = []
        for distance, who, (x, y) in contacts[index]:
            px, py = project(x, y)
            if not (0 <= px < 900 and 0 <= py < 560):
                continue
            side = -1 if px < 450 else 1
            if px < 330 or px > 570:
                side *= -1
            tx = px + side * 112
            ty = min(
                (
                    k
                    for k in range(66, 517, 38)
                    if all(abs(k - h) >= 36 or abs(tx - w) > 210 for w, h in occupied)
                ),
                key=lambda k: abs(k - py),
                default=py,
            )
            occupied.append((tx, ty))
            for color, weight in [(ink, 4), (enemy_color, 2)]:
                g.line((px, py, tx, ty), color, weight)
            g.polygon(
                [(px, py - 11), (px + 10, py), (px, py + 11), (px - 10, py)],
                enemy_color,
                ink,
                2,
            )
            text(
                g,
                tx + side * 5,
                ty,
                f"{who}  {round(distance)}m",
                17,
                enemy_color,
                "lm" if side > 0 else "rm",
                3,
            )
    draw_hits(g, index, project)
    step = next(
        m
        for m in [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]
        if m * scale >= 60
    )
    g.line((18, 537, 18 + step * scale, 537), white, 3)
    text(g, 18, 518, f"{step} m", 15, white, "lm", 2)
    if zoom < 1:
        g.rounded_rectangle((14, 14, 257, 44), 6, fill=ink)
        text(g, 26, 29, "ESTIMATED CONTOURS   /   N UP", 13, grey)
    img.paste(view, (20, 72))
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
    text(d, 946, 380, f"PHASE  {phase}", 16, grey)
    text(d, 1250, 380, str(state["numAlivePlayers"]) + " ALIVE", 16, white, "rm")
    last, tag, note = max(item for item in notices if item[0] <= t)
    if final:
        tag, note = "RESULT", "Final placement  #" + str(match.get("rank", "?"))
    elif jump <= t < landing:
        tag, note = "JUMP", "Squad descending"
    elif t - last > 18 and tag != "FLIGHT":
        tag, note = "MOVEMENT", "Following the squad"
    text(d, 20, 672, tag, 19, gold)
    text(d, 192, 672, note, 22)
    text(
        d,
        1250,
        670,
        f"SQUAD   /   {kills} KILL" + ("S" if kills != 1 else ""),
        19,
        white,
        "rm",
    )
    d.rectangle((20, 705, 1260, 709), "#28404f")
    d.rectangle((20, 705, 20 + 1240 * t / end, 709), gold)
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
