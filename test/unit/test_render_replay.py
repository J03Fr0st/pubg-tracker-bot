"""Run with python -B -m unittest discover -s test/unit -p test_render_replay.py."""

import bisect
import json
import runpy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageDraw


def actor(name, x, health=100):
    return dict(name=name, teamId=2 if name == "Enemy" else 1, health=health,
                location=dict(x=x * 100, y=10000))


def event(second, kind, **fields):
    return dict(_D=f"2026-01-01T00:00:{second:02d}Z", _T="Log" + kind, **fields)


class ReplayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        state = dict(numAlivePlayers=3, safetyZoneRadius=0, poisonGasWarningRadius=0,
                     safetyZonePosition=dict(x=0, y=0), poisonGasWarningPosition=dict(x=0, y=0))
        events = [
            event(0, "MatchStart"),
            event(1, "GameStatePeriodic", gameState=state),
            event(5, "ParachuteLanding", character=actor("A", 100)),
            event(5, "ParachuteLanding", character=actor("B", 120)),
            event(5, "ParachuteLanding", character=actor("Enemy", 140, 40)),
            event(8, "PlayerMakeGroggy", victim=actor("A", 100, 0), weaponName="Molotov"),
            event(10, "PlayerKillV2", victim=actor("A", 100, 0), weaponName="Molotov"),
            event(12, "Heal", character=actor("Enemy", 140, 40), healAmount=15),
            event(18, "PlayerUseThrowable", attacker=actor("B", 120), throwableKind="frag", attackId=7),
            event(19, "PlayerUseThrowable", attacker=actor("B", 120), throwableKind="smoke", attackId=8),
            event(21, "PlayerTakeDamage", attacker=actor("B", 120), victim=actor("Enemy", 140, 55),
                  attackId=7, damage=30, damageTypeCategory="Damage_Explosion_Grenade", weaponName="Frag"),
            event(25, "PlayerKillV2", killer=actor("B", 120), victim=actor("Enemy", 140, 0), weaponName="M416"),
            event(40, "ParachuteLanding", character=actor("A", 3100)),
            event(42, "ParachuteLanding", character=actor("Enemy", 145)),
            event(50, "PlayerPosition", character=actor("B", 120)),
            event(52, "PlayerKillV2", victim=actor("A", 3150, 0)),
        ]
        match = dict(name="Erangel", width=8192, players=["A", "B"], routes=[], mode="duo", events=events)
        with tempfile.TemporaryDirectory() as folder, patch.object(sys, "argv", ["renderer", folder]):
            Path(folder, "match.json").write_text(json.dumps(match), encoding="utf8")
            Image.new("RGB", (1024, 1024)).save(Path(folder, "overview.png"))
            cls.replay = runpy.run_path("scripts/render-replay.py")

    def test_lives(self):
        vitals = self.replay["player_vitals"]
        self.assertEqual(vitals("A", 25), (0, False, True))
        self.assertEqual(self.replay["locate"]("A", 25), (100, 100))
        self.assertEqual(vitals("A", 40), (100, False, False))
        self.assertTrue(vitals("A", 52)[2])
        self.assertEqual(self.replay["nearby"](30), [])
        self.assertEqual(self.replay["nearby"](42)[0][1], "Enemy")

    def test_enemy_heal(self):
        self.assertEqual(self.replay["player_vitals"]("Enemy", 13), (55, False, False))

    def test_notices(self):
        notes = [note for _, _, note in self.replay["notices"]]
        self.assertIn("Molotov knocked A", notes)
        self.assertIn("Molotov eliminated A", notes)
        self.assertIn("B eliminated Enemy (M416)", notes)

    def throwable_pixels(self, second):
        image = Image.new("RGB", (400, 200))
        index = bisect.bisect_left(self.replay["times"], second)
        self.replay["draw_throwables"](ImageDraw.Draw(image, "RGBA"), index,
                                       lambda x, y: (int((x - 100) * 8), int(y)), 2)
        return image

    def test_impact_time(self):
        self.assertEqual(self.throwable_pixels(18).getpixel((320, 100)), (0, 0, 0))
        self.assertNotEqual(self.throwable_pixels(21).getpixel((320, 100)), (0, 0, 0))

    def test_unknown_landing_has_no_blast_at_origin(self):
        image = self.throwable_pixels(19)
        self.assertEqual(image.getpixel((160, 100)), (0, 0, 0))
        self.assertIsNotNone(image.crop((80, 40, 240, 98)).getbbox())
