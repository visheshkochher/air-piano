# Air Piano

A two-handed instrument you play with finger gestures in front of your webcam,
in the browser. One hand plays melody, the other holds chords underneath. Every
note is locked to one musical key, so it's structurally impossible to play a
wrong note.

## Architecture (and why there's some JS in here at all)

You said no JS if it can be avoided — here's the honest tradeoff: getting at the
webcam and getting low-latency audio out of a browser both *require* JS; there's
no way around that part, browsers don't expose those to Python. Streaming video
frames to a Python backend for MediaPipe to process and streaming audio back
would add real lag, which kills the "feel" of an instrument.

So the split is:

- **Python (`app.py`) is the brain.** Every musical and gesture decision — the
  key, the scale, the chord progression, how sensitive taps are, the sound — is
  a plain Python dict (`CONFIG`). This is the file you'll actually edit.
- **JS (`static/js/app.js`) is the plumbing.** It runs MediaPipe's hand tracker
  in the browser (Google's own browser port of MediaPipe — this *is* MediaPipe,
  just the part of it designed to run client-side), reads whatever `CONFIG`
  says, and does the math. You shouldn't need to open this file to change how
  the instrument *sounds* or *feels* — only if you want to change the gesture
  *mechanism* itself.
- **Flask's job** is just to serve the page and hand `CONFIG` to the browser as
  JSON (`window.APP_CONFIG`).

## Setup

```bash
cd air-piano
pip install -r requirements.txt
python app.py
```

Open **http://localhost:5000** in Chrome or Edge (best WebGPU/WASM support for
MediaPipe). Click "Start jamming" — that triggers the camera permission prompt
and starts audio (browsers require a click before they'll play sound).

You do need an actual webcam, and you do need to run this over `http://`
(`python app.py`) rather than opening the HTML file directly — browsers block
camera access on `file://` URLs.

## How to play it

- Hold **both hands up**, fingers pointing roughly upward, palms toward the
  camera — like you're miming an invisible keyboard held vertically in the air.
  The curl detection assumes "up" is extended and "down" is curled, so this
  orientation is what it's tuned for.
- Whichever hand is on the **right side of your screen** plays melody by
  default (`MELODY_SIDE` in `app.py`). The other plays chords.
- **Melody hand:** flick any finger from straight to curled — like plucking a
  harp string — to play a note. Moving your hand up or down *between* plucks
  shifts where the next note lands relative to the last one (not to an
  absolute position), so small movements give you small steps and you can't
  accidentally vault across the keyboard.
- **Chord hand:** hold up 0–4 fingers. 0 = silence, 1–4 walk through the chord
  progression (I → IV → V → vi by default). The chord sustains as long as the
  pose holds and crossfades when you change it.

## Tuning it — all in `app.py`

Everything is commented in `CONFIG` at the top of `app.py`. The big levers:

| Want to... | Edit... |
|---|---|
| Change key | `KEY_ROOT` |
| Change the mood/scale (bluesy, modal, more/fewer notes) | `SCALE_INTERVALS` |
| Make melody notes trigger more/less easily | `FINGER_CURL_MARGIN` |
| Make hand movement change pitch faster/slower | `STEP_SIZE_NORM` |
| Change which chords play / their order | `CHORD_PROGRESSION` |
| Swap which hand plays melody | `MELODY_SIDE` |
| Make chord changes snappier/more stable | `CHORD_DEBOUNCE_FRAMES` |
| Balance melody vs. chord loudness | `MELODY_VOLUME_DB` / `CHORD_VOLUME_DB` |

Save `app.py`, restart `python app.py` (or just let Flask's debug auto-reloader
pick it up), refresh the browser.

## Why it never sounds bad

Major pentatonic (the default scale) has no half-steps in it at all, and the
chord progression (I, IV, V, vi) is built from triads diatonic to the same key.
That combination is the standard trick generative/ambient music tools use to
guarantee consonance — there's no tritone or minor-second clash available
anywhere in the note palette, melody or chords. You can swap `SCALE_INTERVALS`
for the full major scale or a mode for more expressive range, but you'll trade
away a little of that "can't miss" safety net for it.

## Known limits / ideas to push further

- Only 4 fingers (not thumb) are used for both hands, to dodge the
  left/right-hand mirroring ambiguity that thumb-extension detection runs
  into. The skeleton overlay still draws the thumb, it's just not load-bearing.
- If your hands cross to the opposite side of the screen, the melody/chord
  role assignment follows screen position, so the roles will swap with them.
- Ideas if you want to keep building: octave-shift the chord hand by its
  overall height, add a third "fist = sustain pedal" gesture, swap
  `Tone.PolySynth` voices for `Tone.Sampler` with real piano samples, or add a
  second melody voice that doubles in 3rds for an instant harmony layer.
