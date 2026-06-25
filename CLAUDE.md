# CLAUDE.md

Context for working on **Air Piano** in this repo. Read this before making
changes — most of the non-obvious decisions here were deliberate, not
accidental, and are noted below so you don't "fix" them back to something
that was already tried and rejected.

## What this is

A two-handed instrument played via webcam hand gestures in the browser. Right
hand plays a sustained synth pad — index finger height controls pitch, finger
tilt controls effects. Left hand holds chords by showing a finger count.
Everything is locked to one key/scale so it's structurally impossible to play
a wrong note. An optional 16-step drum loop can be toggled on/off. A live
looper lets you record a phrase and play it back in a loop while continuing
to play on top. Scale, key, and octave can all be changed live via UI.

## Architecture — the one thing to internalize first

This is a Flask app, but Flask's job is small: serve one page and hand the
browser a JSON config. **`app.py`'s `CONFIG` dict is the single source of
truth for every musical and gesture-sensitivity value.** `static/js/app.js`
reads `window.APP_CONFIG` and contains no hardcoded music-theory or
sensitivity numbers of its own — it's the *mechanism*, `CONFIG` is the
*decisions*.

**When adding a feature that involves a tunable number** (a new threshold, a
new interval, a new volume, a new timing window) — add it to `CONFIG` in
`app.py` with a comment explaining what it does and what raising/lowering it
does, then read it from `CFG.YOUR_KEY` in `app.js`. Do not hardcode the
number directly in JS.

Why there's JS at all: webcam access and low-latency audio are not available
to a Python backend in a browser context — streaming frames to Python and
audio back would add real, feel-breaking latency. So hand tracking
(MediaPipe's browser/WASM port — `@mediapipe/tasks-vision`, loaded from
jsdelivr CDN, `@latest`) and audio (Tone.js, also CDN) both run client-side.
There's no build step, no `npm install`, no bundler — `app.js` is a plain ES
module loaded directly by the browser via `<script type="module">`.

## File map

```
app.py                 Flask route + CONFIG (the brain — edit this most)
templates/index.html   Page shell, injects CONFIG as window.APP_CONFIG
static/js/app.js       MediaPipe + gesture logic + Tone.js audio (the plumbing)
static/css/style.css   Dark studio-panel theme; amber = melody hand, teal = chord hand
README.md              User-facing setup + how-to-play
```

## Implementation notes (the non-obvious parts)

**Hand role assignment is by screen position, not MediaPipe's handedness
label.** `screenSideOf()` in `app.js` checks raw landmark x < 0.5. The video
and canvas are both CSS-mirrored (`scaleX(-1)`) for a natural selfie view, so
raw-x-on-the-left visually lands on screen-right. `CONFIG.MELODY_SIDE`
("right"/"left") is compared against this screen-side, not against
MediaPipe's own Left/Right classification — that classification gets
confusing under mirroring and screen-side is simpler and more robust. Don't
switch this back to using `handedness` output without re-deriving the mirror
math.

**Thumb is excluded from all gesture logic, on both hands.** Only
index/middle/ring/pinky are tracked (see `FINGERS` const). Thumb extension is
geometrically different (lateral, not up/down) and behaves inconsistently
between the two mirrored hands. The skeleton overlay still draws it for
visual completeness; it just isn't load-bearing for any decision.
(Exception: the chord pinch gesture uses the thumb TIP landmark lm[4], but
only as a distance measurement — it doesn't check if the thumb is "extended"
in the `isExtended` sense.)

**Melody hand model** (theremin-style continuous pad), in `updateMelodyHand` /
`resetMelodyHand`:
1. **Height → pitch**: The index fingertip y (`landmarks[8].y`), smoothed by
   `MELODY_POSITION_SMOOTHING`, is mapped to a scale index via
   `heightToScaleIndex`. The vertical band is set by `MELODY_RANGE_TOP_NORM` /
   `MELODY_RANGE_BOTTOM_NORM`. High in frame = high note.
2. **Sustain model**: `triggerAttack` is called once when the hand enters the
   frame. Pitch changes use `melodySynth.frequency.rampTo(freq, MELODY_GLIDE_S)`
   — this glides to the new note *without* re-triggering the envelope, giving a
   smooth theremin-like slide instead of clicking between discrete notes.
3. **Hand leaves**: `triggerRelease` is called, and the `MELODY_RELEASE_S`
   envelope tail handles the slow fade-out. If the hand comes back before the
   release finishes, `triggerAttack` restarts the sustain.
4. **Angle → effects**: The tilt of the index finger from vertical
   (`indexFingerAngle`, using tip `lm[8]` vs MCP base `lm[5]`) modulates three
   effects simultaneously — filter cutoff (`MELODY_FILTER_FREQ_MIN/MAX`),
   distortion (`MELODY_DISTORTION_MAX`), and reverb wet (`MELODY_REVERB_WET_MIN/MAX`).
   Finger straight up = bright, dry, clean. Tilted horizontal = dark, distorted,
   heavily reverberant. All three move together so it feels like one gesture.
5. **Entry velocity**: When the hand first enters the frame, `lm[8].y` at
   entry time maps to `triggerAttack` velocity. High in frame (low y) = soft
   attack; low in frame (high y) = loud attack. Range is `MELODY_VELOCITY_MIN`
   to `MELODY_VELOCITY_MAX`.
6. **Fist → octave jump**: Before processing pitch, `countExtendedFingers` is
   called on the melody hand. If count === 0 (fist), `melodyState.fistFrames`
   increments. After `MELODY_FIST_DEBOUNCE_FRAMES` consecutive fist frames,
   `shiftOctave()` fires once (guarded by `fistTriggered`). Octave cycles
   from `MELODY_OCTAVE` through `MELODY_OCTAVE_MAX`, then wraps to
   `MELODY_OCTAVE_MIN`. While fist is held, pitch/effects update is skipped
   (note holds at last value). When fingers extend, `fistTriggered` resets.

**Melody synth chain**: `Tone.Synth` (fatsawtooth, 3-voice spread) →
`Tone.Filter` (lowpass) → `Tone.Chorus` → `Tone.Distortion` → `Tone.Freeverb`
→ output. Using `Tone.Synth` (single voice) rather than `PolySynth` because we
only ever play one melody note at a time and need direct access to
`melodySynth.frequency` for the pitch glide. `Freeverb` is algorithmic and
synchronous; `Tone.Reverb` (convolution-based) needs async impulse-response
generation, which is needless complexity here.

**Chord hand**: finger count (0–4, thumb excluded) is debounced over
`CHORD_DEBOUNCE_FRAMES` consecutive frames before the chord changes
(`updateChordHand`/`applyChord`), to prevent flicker from ambiguous poses.
Chord notes sustain (`triggerAttack`/`triggerRelease`, not
`triggerAttackRelease`) for as long as the pose holds. The chord synth
(`PolySynth` with sine oscillator, slow attack) feeds through the shared
`Freeverb` but bypasses the melody effects chain.

**Pinch-to-hold chord**: In `updateChordHand`, the Euclidean distance between
`lm[4]` (thumb tip) and `lm[8]` (index tip) is computed each frame. If below
`CHORD_PINCH_THRESHOLD` (normalised coords), `chordState.locked` is set to
`true`. While locked, the debounce path is skipped entirely — the chord holds
even if the hand leaves frame. A "HELD" badge appears in the chord panel.
Pinching again (distance rises above threshold) unlocks. If the hand leaves
frame while locked, the lock is released automatically.

**Scale/key/octave switching**: `currentKey`, `currentScaleIntervals`, and
`currentOctave` are JS module-level `let` variables (not frozen copies of
CONFIG). `buildScaleNotes()` and `buildChordNotes()` read these instead of
`CFG.KEY_ROOT` / `CFG.SCALE_INTERVALS` / `CFG.MELODY_OCTAVE`, so any change
immediately takes effect on the next `updateScaleNotes()` call. `buildLadder()`
clears `rungEls` (with `rungEls.length = 0`) before rebuilding — watch out for
this if adding ladder-dependent code; don't cache rung references across scale
changes.

**Beat cycle**: a 16-step drum sequencer driven by `Tone.getTransport()` and a
`Tone.Sequence`. Three synths — `MembraneSynth` (kick), `NoiseSynth` (snare),
`MetalSynth` (hi-hat) — fire dry (straight to destination, no reverb) on their
respective pattern steps. The beat toggle button starts/stops the Sequence.
The Transport is only stopped when BOTH the beat AND the looper are inactive
(so they can coexist). Beat patterns are defined in `CONFIG` as 16-element
arrays of 1/0. `Tone.getTransport()` (not `Tone.Transport`) is the correct
API in Tone.js 15.

**Beat step indicator**: `Tone.getDraw().schedule()` is used inside the
`Tone.Sequence` callback to push DOM updates (`highlightStep(step)`) to the
correct audio-frame boundary. This is important — do not update DOM directly
inside a Tone scheduled callback; always use `Tone.getDraw().schedule()` there.
The 16 `.step-cell` divs are built by `buildStepGrid()` at init time.

**Audio context + camera**: both `Tone.start()` and `getUserMedia()` live inside
the Start-button click handler because browsers require a user gesture for both.

**Session looper**: `recState` tracks recording state. `recordEvent(ev)` is
called from the melody and chord code paths only while `recState.recording` is
true. Events are `{ type, time (relative), ...payload }`. On playback,
`Tone.Part` is built from the event array with `loop = true` and
`loopEnd = recState.duration`. The looper fires on **separate synths**
(`loopMelodySynth`, `loopChordSynth` — same timbres at lower DB) so live
hands and the loop play simultaneously without fighting over voices. The loop
synths connect into the shared melody effects chain and reverb. Transport is
shared with the beat — stopping the beat does not stop the looper, and vice
versa. Stopping the loop calls `releaseAll()` on the loop chord synth to
prevent stuck notes.

**Live settings panel**: collapsible div below the header. Each slider element
maps to a `CFG[key]` write on `input`. Sliders that need immediate audio
response (room size, filter high) also call the relevant Tone node directly.
Sliders for values consumed each frame (smoothing, angle, etc.) only need the
`CFG` write. The panel is initialized in `initSettingsPanel()` which runs at
module load (safe — does not touch audio nodes).

## Constraints to keep in mind

- No build step on the frontend. Don't introduce one (bundler, TS, npm
  scripts) without a real reason.
- MediaPipe and Tone.js are pulled from CDN at runtime, not vendored. If hand
  tracking or audio mysteriously breaks with no code changes, check whether the
  CDN resolved a new breaking version — pin a specific `@mediapipe/tasks-vision`
  version in the import and the wasm path together (they must match).
- Must be served over `http://`, not opened as a `file://` HTML file — camera
  access is blocked on `file://`.
- Nothing here can be tested fully headlessly (webcam + audio + a real human
  hand). What *can* be checked without a browser:
  - `node --check static/js/app.js` (copy/rename to `.mjs` first) for syntax.
  - Flask's test client (`app.test_client().get("/")`) to confirm the page
    renders and `CONFIG` serializes into it without Jinja/JSON errors.
  - Manual reasoning about the MIDI/interval math in `buildScaleNotes` /
    `buildChordNotes` — pure functions, easy to trace against `CONFIG` values.
  Don't claim something "works" beyond what these checks cover — flag what
  still needs a real camera test.

## Where new features probably belong

- New musical behavior (different scale, chord voicings, pitch mapping) →
  add to `CONFIG` in `app.py` first, wire it up in `app.js` second.
- New gesture mechanism (octave shift, sustain pedal, velocity control) →
  new state object + update function in `app.js`, config-driven.
- New effect (chorus depth, delay, etc.) → add to the melody chain in
  `setupAudio`, expose the parameter(s) via `CONFIG`.
- New visual feedback → `style.css` + the relevant `update*`/`draw*` function;
  follow the amber-for-melody/teal-for-chord color convention.
- Changing the beat pattern → edit `BEAT_PATTERN_KICK/SNARE/HIHAT` arrays in
  `CONFIG`. All 16 elements must be 1 or 0.
- New settings slider → add the slider element to the settings panel in
  `index.html`, then add an entry in the `sliders` array in `initSettingsPanel()`
  in `app.js` mapping its id to the CONFIG key (and optionally an `apply`
  function for live audio updates).
