"""Scenario tests of the counting logic (synthetic tracks, no camera needed).

Geometry like the store cameras: the camera hangs inside and looks at the door, so OUTSIDE is the top of
the picture and INSIDE the bottom. Zone A = y < 0.35, B = 0.35–0.50, C = y > 0.50 (foot point).
"""
import os
import sqlite3
import sys
import tempfile

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from sy_vision.detector import Detection  # noqa: E402
from sy_vision.logic import CameraLogic  # noqa: E402
from sy_vision.outbox import Outbox  # noqa: E402
from sy_vision.replay import fmt, parse_ist  # noqa: E402

W, H, FPS = 640, 360, 4.0
CAM = {
    "camera_id": "TEST-1",
    "store": "PERAMBRA",
    "zone_outside": [[0, 0], [1, 0], [1, 0.35], [0, 0.35]],
    "zone_threshold": [[0, 0.35], [1, 0.35], [1, 0.5], [0, 0.5]],
    "zone_inside": [[0, 0.5], [1, 0.5], [1, 1], [0, 1]],
    "exclusions": [],
}
FRAME = np.full((H, W, 3), 90, np.uint8)


def box_at(x, footy, h=120, score=0.8):
    return Detection(x - 25, footy - h, x + 25, footy, score)


def path(y0, y1, n):
    return list(np.linspace(y0 * H, y1 * H, n))


def simulate(people, seconds, cam=CAM, start=1_796_000_000.0):
    """people: list of (x, [foot_y per frame or None], start_frame, score)."""
    logic = CameraLogic(cam, FPS)
    events = []
    n = int(seconds * FPS)
    for f in range(n):
        ts = start + f / FPS
        dets = []
        for x, ys, s0, score in people:
            k = f - s0
            if 0 <= k < len(ys) and ys[k] is not None:
                dets.append(box_at(x, ys[k], score=score))
        events += logic.step(FRAME, ts, dets)
    events += logic.finish(start + n / FPS)
    return events, logic


def kinds(evs):
    return sorted(e.kind for e in evs)


def test_standing_outside_no_entry():
    ys = [0.2 * H] * 200
    ev, _ = simulate([(320, ys, 0, 0.85)], 60)
    assert ev == []


def test_passing_outside_no_count():
    ys = [0.15 * H + i * 0.3 for i in range(60)]  # walks across outside, never reaches the door
    ev, _ = simulate([(100 + 0, ys, 0, 0.8)], 20)
    assert ev == []


def test_valid_entry_and_photo_inside():
    ys = path(0.2, 0.9, 16) + [0.9 * H] * 12
    ev, _ = simulate([(320, ys, 0, 0.8)], 10)
    assert kinds(ev) == ["entry"]
    e = ev[0]
    assert e.photo_jpeg and e.photo_ts >= e.event_ts  # photo taken after the crossing
    assert e.box[3] / H > 0.5  # the person was INSIDE (zone C) in the photo


def test_valid_exit_photo_from_inside():
    ys = [0.9 * H] * 8 + path(0.9, 0.1, 16) + [0.1 * H] * 8
    ev, _ = simulate([(320, ys, 0, 0.8)], 10)
    assert kinds(ev) == ["exit"]
    assert ev[0].box[3] / H >= 0.35  # photo while still inside / on the threshold
    assert ev[0].photo_ts <= ev[0].event_ts


def test_approach_and_turn_back():
    ys = path(0.2, 0.45, 8) + [0.45 * H] * 6 + path(0.45, 0.15, 8) + [0.15 * H] * 8
    ev, _ = simulate([(320, ys, 0, 0.8)], 10)
    assert ev == []


def test_dithering_on_threshold_counts_once():
    ys = path(0.2, 0.6, 10)
    for _ in range(4):
        ys += path(0.6, 0.45, 3) + path(0.45, 0.6, 3)
    ys += [0.8 * H] * 10
    ev, _ = simulate([(320, ys, 0, 0.8)], 15)
    assert kinds(ev) == ["entry"]


def test_mannequin_at_doorway_never_counts():
    # Detected as a person with high confidence, standing on the threshold, all day.
    ys = [0.47 * H] * int(600 * FPS)
    ev, logic = simulate([(300, ys, 0, 0.84)], 600)
    assert ev == []
    assert len(logic.static.items) == 1  # learned as a static object


def test_mannequin_repositioned_and_detection_flicker():
    a = [0.47 * H] * int(120 * FPS)
    b = [0.55 * H] * int(120 * FPS)  # moved by staff (between two detections it "jumps")
    ev, logic = simulate([(300, a, 0, 0.84), (420, b, len(a), 0.84)], 240)
    assert ev == []


def test_person_standing_still_near_mannequin_then_walking_in_is_counted():
    mann = [0.47 * H] * int(200 * FPS)
    person = [0.2 * H] * int(70 * FPS) + path(0.2, 0.85, 14) + [0.85 * H] * 10  # waits 70 s outside, then enters
    ev, _ = simulate([(300, mann, 0, 0.84), (420, person, 0, 0.8)], 200)
    assert kinds(ev) == ["entry"]


def test_two_people_together_both_counted():
    p1 = path(0.15, 0.9, 16) + [0.9 * H] * 8
    p2 = path(0.1, 0.85, 16) + [0.85 * H] * 8
    ev, _ = simulate([(250, p1, 0, 0.8), (400, p2, 1, 0.75)], 10)
    assert kinds(ev) == ["entry", "entry"]


def test_brief_occlusion_no_double_count():
    ys = path(0.2, 0.9, 16)
    ys = ys[:9] + [None] * 4 + ys[13:] + [0.9 * H] * 8  # hidden for 1 s while crossing
    ev, _ = simulate([(320, ys, 0, 0.8)], 10)
    assert kinds(ev) == ["entry"]


def test_single_frame_detection_never_counts():
    ys = [None] * 4 + [0.9 * H] + [None] * 30
    ev, _ = simulate([(320, ys, 0, 0.9)], 10)
    assert ev == []


def test_exclusion_zone():
    cam = {**CAM, "exclusions": [[[0.40, 0.40], [0.55, 0.40], [0.55, 0.52], [0.40, 0.52]]]}
    ys = [0.47 * H] * 100
    ev, _ = simulate([(300, ys, 0, 0.84)], 25, cam=cam)
    assert ev == []


def test_event_time_is_footage_time_not_processing_time():
    start = parse_ist("2026-11-28 21:58:00")  # previous day's closing, processed "today"
    ys = [0.9 * H] * 8 + path(0.9, 0.1, 16) + [0.1 * H] * 8
    ev, _ = simulate([(320, ys, 0, 0.8)], 10, start=start)
    assert fmt(ev[0].event_ts).startswith("2026-11-28 21:58")


def test_restart_resend_no_duplicate():
    ys = path(0.2, 0.9, 16) + [0.9 * H] * 8
    ev, _ = simulate([(320, ys, 0, 0.8)], 8)
    with tempfile.TemporaryDirectory() as d:
        ob = Outbox(os.path.join(d, "o.sqlite"), None)
        assert ob.add(ev[0]) is True
        ob2 = Outbox(os.path.join(d, "o.sqlite"), None)  # "after a restart"
        assert ob2.add(ev[0]) is False
        assert sqlite3.connect(os.path.join(d, "o.sqlite")).execute("select count(*) from events").fetchone()[0] == 1


if __name__ == "__main__":
    import inspect

    fails = 0
    for name, fn in sorted(inspect.getmembers(sys.modules[__name__], inspect.isfunction)):
        if name.startswith("test_"):
            try:
                fn()
                print("PASS", name)
            except AssertionError as e:
                fails += 1
                print("FAIL", name, e)
    sys.exit(1 if fails else 0)
