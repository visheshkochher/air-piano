"""
Air Piano — Flask server
=========================

This file is the ONLY place you should need to edit in Python to change how
the instrument behaves: the key it's in, the scale, the chord progression,
how sensitive the gesture detection is, the sound, etc.

The browser side (static/js/app.js) just reads the CONFIG dict below (it's
injected into the page as `window.APP_CONFIG`) and does what it's told. You
should not need to open app.js at all unless you want to change the gesture
*logic* itself (not just the numbers/notes).

Run with:
    pip install -r requirements.txt
    python app.py
Then open http://localhost:9000 in Chrome or Edge (needs webcam access).
"""

from flask import Flask, render_template

app = Flask(__name__)

# ---------------------------------------------------------------------------
# CONFIG — everything musical/tunable lives here.
# ---------------------------------------------------------------------------
CONFIG = {

    # --- Key & scale -------------------------------------------------------
    "KEY_ROOT": "C",

    # SCALE_INTERVALS: semitone offsets from the root within one octave.
    # Major pentatonic (default) — no half-steps, impossible to play a wrong note.
    #   Minor pentatonic:  [0, 3, 5, 7, 10]  (bluesy)
    #   Major scale:       [0, 2, 4, 5, 7, 9, 11]
    #   Dorian:            [0, 2, 3, 5, 7, 9, 10]
    "SCALE_INTERVALS": [0, 2, 4, 7, 9],

    # How many octaves the melody hand spans vertically.
    "MELODY_OCTAVES": 2,
    "MELODY_OCTAVE": 4,   # e.g. 4 → starts at C4 (middle C)
    "CHORD_OCTAVE": 3,    # chords sit an octave below the melody

    # --- Chords (left hand by default) ------------------------------------
    # Keyed by extended finger count (1–4). 0 fingers = silence.
    "CHORD_PROGRESSION": {
        "1": {"name": "I",  "semitones": [0, 4, 7]},     # C major
        "2": {"name": "IV", "semitones": [5, 9, 12]},    # F major
        "3": {"name": "V",  "semitones": [7, 11, 14]},   # G major
        "4": {"name": "vi", "semitones": [9, 12, 16]},   # A minor
    },

    # --- Hand roles -------------------------------------------------------
    "MELODY_SIDE": "right",

    # --- Melody gesture ---------------------------------------------------
    # The HEIGHT of the index fingertip picks the note continuously (theremin
    # style). The synth sustains as long as the hand is in frame, and fades
    # out slowly when the hand leaves.

    # Vertical band of the frame (0 = top, 1 = bottom) mapped to the full
    # note range. Narrow this if you want a smaller hand-travel range.
    "MELODY_RANGE_TOP_NORM": 0.08,
    "MELODY_RANGE_BOTTOM_NORM": 0.92,

    # Smoothing on the index fingertip height (0–1).
    # Higher = steadier note selection, lower = snappier but jitterier.
    "MELODY_POSITION_SMOOTHING": 0.55,

    # How fast (seconds) the pitch glides to a new note as the hand moves.
    # Low = crisp step, higher = legato glide.
    "MELODY_GLIDE_S": 0.06,

    # --- Angle → effects --------------------------------------------------
    # The tilt of the index finger (tip vs MCP base) modulates filter cutoff,
    # distortion amount, and reverb wetness simultaneously.
    # Finger straight up → bright, dry, clean.
    # Finger tilted horizontal → dark, distorted, heavily reverberant.

    # Smoothing on the finger angle (0–1).
    "MELODY_ANGLE_SMOOTHING": 0.35,

    # Filter cutoff range (Hz). High end = clean/open, low end = muffled.
    "MELODY_FILTER_FREQ_MIN": 350,
    "MELODY_FILTER_FREQ_MAX": 4000,

    # Max distortion amount (0–1) at full tilt.
    "MELODY_DISTORTION_MAX": 0.55,

    # Reverb wet range (0–1).
    "MELODY_REVERB_WET_MIN": 0.15,
    "MELODY_REVERB_WET_MAX": 0.85,

    # --- Melody synth envelope --------------------------------------------
    "MELODY_ATTACK_S": 0.25,   # slow attack for pad feel
    "MELODY_RELEASE_S": 3.0,   # how many seconds the note fades after the hand leaves

    # --- Chord hand -------------------------------------------------------
    # How far above its own knuckle (PIP) a fingertip must be to count as
    # "extended". In normalised frame height (0–1). Raise if the chord hand
    # triggers too easily; lower if you have to really splay your fingers.
    "FINGER_CURL_MARGIN": 0.02,

    # Consecutive frames the finger count must hold steady before the chord
    # actually changes. Prevents flicker from briefly ambiguous poses.
    "CHORD_DEBOUNCE_FRAMES": 4,

    # --- Sound ------------------------------------------------------------
    "MELODY_VOLUME_DB": -8,
    "CHORD_VOLUME_DB": -14,
    "REVERB_ROOM_SIZE": 0.72,

    # --- Beat cycle -------------------------------------------------------
    # 16-step patterns (1 = hit, 0 = rest). Each step is one 16th note.
    # Toggle the beat on/off with the ▶ beat button in the UI.
    "BEAT_BPM": 120,
    "BEAT_PATTERN_KICK":  [1, 0, 0, 0,  1, 0, 0, 0,  1, 0, 0, 0,  1, 0, 0, 0],
    "BEAT_PATTERN_SNARE": [0, 0, 0, 0,  1, 0, 0, 0,  0, 0, 0, 0,  1, 0, 0, 0],
    "BEAT_PATTERN_HIHAT": [1, 0, 1, 0,  1, 0, 1, 0,  1, 0, 1, 0,  1, 0, 1, 0],
    "BEAT_KICK_VOLUME_DB": -8,
    "BEAT_SNARE_VOLUME_DB": -14,
    "BEAT_HIHAT_VOLUME_DB": -22,

    # --- Scale options ----------------------------------------------------
    # Named presets shown as buttons in the UI. The player switches live.
    # SCALE_DEFAULT must match one key here; SCALE_INTERVALS sets the starting
    # scale (major pentatonic). Raise/lower numbers = semitone offsets from root.
    "SCALE_OPTIONS": {
        "major-pent": [0, 2, 4, 7, 9],
        "minor-pent": [0, 3, 5, 7, 10],
        "major":      [0, 2, 4, 5, 7, 9, 11],
        "dorian":     [0, 2, 3, 5, 7, 9, 10],
        "blues":      [0, 3, 5, 6, 7, 10],
    },
    "SCALE_DEFAULT": "major-pent",

    # All 12 chromatic roots available for key selection in the UI.
    "KEY_OPTIONS": ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"],

    # --- Octave jump gesture ----------------------------------------------
    # Make a fist on the melody hand and hold it for MELODY_FIST_DEBOUNCE_FRAMES
    # consecutive frames to cycle the starting octave up by 1.
    # The octave wraps: MAX → MIN → MAX …
    # Raise DEBOUNCE if accidental fist poses trigger it; lower for faster response.
    "MELODY_OCTAVE_MIN": 3,
    "MELODY_OCTAVE_MAX": 6,
    "MELODY_FIST_DEBOUNCE_FRAMES": 12,

    # --- Pinch-to-hold chord ----------------------------------------------
    # Normalised Euclidean distance between thumb tip (lm[4]) and index tip (lm[8])
    # below which the current chord latches on the chord hand.
    # The chord then sustains even if you lower your hand — pinch again to unlock.
    # Raise if pinch triggers unintentionally; lower if hard to trigger.
    "CHORD_PINCH_THRESHOLD": 0.07,

    # --- Velocity from entry height ---------------------------------------
    # When the melody hand first appears, the index fingertip y-position sets
    # the synth attack velocity: low y (hand high in frame) = soft, high y = loud.
    "MELODY_VELOCITY_MIN": 0.4,
    "MELODY_VELOCITY_MAX": 1.0,

    # --- Loop synth volumes -----------------------------------------------
    # Session looper plays back on separate synths so live playing and the loop
    # can sound simultaneously without fighting over the same voices.
    "LOOP_MELODY_VOLUME_DB": -14,
    "LOOP_CHORD_VOLUME_DB": -18,

    # --- Camera -----------------------------------------------------------
    "CAMERA_WIDTH": 960,
    "CAMERA_HEIGHT": 720,
}


@app.route("/")
def index():
    return render_template("index.html", config=CONFIG)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=9000, debug=True)
