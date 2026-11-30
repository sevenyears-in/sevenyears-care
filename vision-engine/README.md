# Seven Years local vision engine (sy-vision)

Counts people at the store entrances **on your own PC**. No paid AI, no per-photo charges.
It sends Seven Years Care one event per confirmed entry or exit, each with an evidence photo, plus a health report every minute.

```
VIGI recorder (each store) --RTSP video--> engine PC (this program) --HTTPS events + photos--> care.sevenyears.in
```

## What it does (and what it doesn't)

* **It detects people** with YOLOX-S, a free and commercially licensed model, running on the PC's processor (no graphics card needed).
* **It follows each person** with a temporary track number. That number is never an employee's identity.
* **It counts an entry** only when a person walks **A Outside → B Threshold → C Inside** and is seen inside. An exit is counted the other way.
  * A person standing, waiting or walking past outside: never counted.
  * A person who comes to the door and turns back: never counted.
  * A person dithering on the threshold: counted once.
* **Mannequins can never be counted**, because they never make that walk.
  * Anything human-shaped that has not moved for 45 s is marked as a static object, and its position is remembered.
  * If a mannequin is moved, the new position is learned and the old one is forgotten after 6 h.
  * A real person standing still is never excluded. As soon as they move, they are a person again.
* **It picks the evidence photo.**
  * Entry: the sharpest, clearest frame taken *inside* the store in the 2 s after crossing.
  * Exit: the best frame taken *still inside* the store in the 2 s before stepping out.
* **It classifies staff and customers.** Colours on the upper body and legs are combined with the Seven Years logo / "7" (matched against your reference photos) and a small model trained only on photos a manager has verified.
  * Black or maroon clothes alone **never** make someone staff. Without a second sign, the person stays *Unclassified* and goes for review.
  * At night the cameras switch to infra-red (no colour), so black and maroon cannot be told apart. Those events are flagged.
* **Event time = the time it happened**, never the time it was processed, so a late delivery cannot move an event to another day.
* **Events are written to disk before sending.** Each has a unique ID, so a network cut, restart or power failure never loses or duplicates one.

## Set-up, step by step (about 1 hour)

**Before you start.** Choose the PC that will run the engine. It must stay on 24 hours and must be able to reach each store's VIGI recorder.
* The office PC (static IP, runs 24 h for eTimeTrackLite) is the first choice: no new hardware is needed.
* Each store's router must then forward the recorder's RTSP port (554) to the recorder. Allow only the office's static IP. This is a router setting, not a cost.

1. **Database (once):** Supabase → *SQL Editor* → *New query* → paste `supabase/vision-engine.sql` → *Run*.
2. **Care:** *Settings → Attendance → Cameras* → **Create key** → **Show** → copy the key.
3. **Add the cameras in Care:** **+ Add camera** →
   * Camera ID `PERAMBRA-9`, store PERAMBRA, **Save**.
   * Repeat for `VATAKARA-4` and `PERINTHALMANNA-4`.
4. **Python:** on the engine PC, install Python 3.12 from python.org. Tick **"Add python.exe to PATH"**.
5. **Copy** the `vision-engine` folder to the engine PC, for example `C:\sy-vision`.
6. **Settings:** copy `settings.example.json` to `settings.json`, open it in Notepad, and fill in:
   * `engine_key`: the key from step 2.
   * Each camera's `stream_url`, in TP-Link's format: `rtsp://USER:PASSWORD@RECORDER-ADDRESS:554/live/CHANNEL/2/avm`. The `2` means the sub-stream.
   * Test each address first in VLC (*Media → Open Network Stream*).
7. **Install:** right-click *Start* → *Terminal (Admin)* → `cd C:\sy-vision` → `powershell -ExecutionPolicy Bypass -File install.ps1`.
   * This downloads the models, runs the tests, and registers the engine to start with Windows and restart by itself.
8. **Draw the zones in Care:** *Settings → Attendance → Cameras* → **Refresh snapshots** → wait 1 minute → **Edit** each camera:
   * **A · Outside**: the floor outside the glass door.
   * **B · Entrance threshold**: the strip of floor in the doorway.
   * **C · Inside**: the shop floor just inside.
   * **Exclusion**: optional, around a mannequin plinth or a poster.
   * Click to place points, then **Finish shape**, then **Save**. Draw on the floor: a person counts where their feet are.
9. **Measure speed on this PC:** `.venv\Scripts\python -m sy_vision.bench`.
   * Keep *frames checked per second* at 4 if the PC manages it. Otherwise lower it, or use `yolox_tiny.onnx` in `settings.json`.
10. **Check it works:** walk in and out of a store. The crossing should appear in *My Performance → Camera counts* within a minute.

## Accuracy test (required before relying on the counts)

1. Export a 1-hour clip per camera from VIGI VMS:
   * a busy hour;
   * opening;
   * closing;
   * Perambra at night with the mannequin.
2. Watch the clip and note every real crossing in a CSV:
   ```
   time,kind
   2026-12-01 10:02:15,entry
   2026-12-01 10:05:40,exit
   ```
3. Run:
   `.venv\Scripts\python -m sy_vision.replay --video clip.mp4 --start "2026-12-01 10:00:00" --camera PERAMBRA-9 --truth truth.csv --photos check\`
4. The report shows matched, missed and false crossings, plus precision and recall for each camera. Keep those numbers as the acceptance evidence.

## Recovering the missing days (from 28 Nov 2026, 3:30 PM)

The recorders still hold the video, until their disks overwrite it.

* **From exported clips:** run `replay --send` on each clip (same command as above, plus `--send`). The events go to Care marked *recovered from recording*.
* **Directly from the recorder:**
  * Use the playback address `rtsp://USER:PASSWORD@ADDRESS:554/replay/9/2/avm?starttime=20261128t100000z&endtime=20261128t163000z` as `--video`.
  * The times in the address are UTC (India time minus 5 h 30 min). `--start` is the India time.
  * Playback runs at normal speed, so exporting clips is faster.
* Processing the same clip twice never doubles a count.
* Any period whose recording is no longer on the recorder **cannot be recovered**. It stays visible in Care as a gap. Nothing is estimated.

## Learning from corrections (controlled)

* Managers mark events as correct, or correct them, in *Camera counts*. Only these verified photos are used for learning.
* With at least 15 verified photos each of staff, Store Manager and customer, run:
  `.venv\Scripts\python -m sy_vision.train --deploy`
* Photos from the same day and camera never appear in both the training and the test set.
* The new version is used only if it is at least as accurate as the current one.
* All versions are listed in Care, and you can switch back at any time.

## Health and recovery

* A camera that disconnects is reconnected automatically, waiting 2 s, then longer, up to 60 s between tries.
* A crashed camera worker is restarted, and a crashed engine restarts after 15 s.
* After a PC restart, the engine starts with Windows. Unsent events are delivered, and nothing is counted twice.
* In Care, each camera shows one of these states:
  * online and counting;
  * online but counting unavailable;
  * camera disconnected;
  * engine not reporting.
* Store counts read **"Unavailable"** or **"N+ (incomplete)"** instead of a false zero whenever counting was down. The periods not counted are listed.

## Undo

* `rollback.ps1` stops the engine and removes it from start-up.
* Care keeps working. Camera counts then read "unavailable".
