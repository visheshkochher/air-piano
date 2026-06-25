// =============================================================================
// Air Piano — gesture + audio engine
// =============================================================================
// Tunable values come from window.APP_CONFIG (Flask renders from app.py CONFIG).
// This file is the mechanism; CONFIG is the decisions.
//
// Model overview:
//   Melody hand  — theremin-style continuous pad synth. Index fingertip HEIGHT
//                  picks the note; pitch glides smoothly as the hand moves.
//                  INDEX FINGER TILT drives filter cutoff + distortion + reverb.
//                  FIST (0 extended fingers, held for debounce frames) cycles
//                  the active octave up.
//                  Synth sustains while the hand is in frame; fades slowly out
//                  (via release envelope) when the hand leaves.
//                  Entry height sets attack velocity: low entry = loud.
//   Chord hand   — finger count (0–4, thumb excluded) selects a sustained chord.
//                  Debounced so flickery poses don't cause rapid chord churn.
//                  PINCH (thumb tip near index tip) latches the chord so it
//                  sustains even when the hand drops.
//   Beat cycle   — optional 16-step drum machine with live step indicator and
//                  a BPM slider.
//   Scale/key    — pill buttons switch scale preset and root key on the fly.
//   Settings     — collapsible panel of range sliders for live CFG tweaking.
//   Looper       — record a phrase and loop it back on separate synths so live
//                  playing and the loop sound simultaneously.
// =============================================================================

import {
  FilesetResolver,
  HandLandmarker,
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/vision_bundle.mjs";

const CFG = window.APP_CONFIG;

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
const video         = document.getElementById("video");
const canvas        = document.getElementById("overlay");
const ctx           = canvas.getContext("2d");
const startOverlay  = document.getElementById("startOverlay");
const startButton   = document.getElementById("startButton");
const statusText    = document.getElementById("statusText");
const ladderEl      = document.getElementById("ladder");
const chordNameEl   = document.getElementById("chordName");
const chordNotesEl  = document.getElementById("chordNotes");
const chordLockEl   = document.getElementById("chordLock");
const beatToggleBtn = document.getElementById("beatToggle");
const octaveDisplay = document.getElementById("octaveDisplay");
const keyButtonsEl  = document.getElementById("keyButtons");
const scaleButtonsEl= document.getElementById("scaleButtons");
const stepGridEl    = document.getElementById("stepGrid");
const bpmSlider     = document.getElementById("bpmSlider");
const bpmDisplay    = document.getElementById("bpmDisplay");
const settingsToggle= document.getElementById("settingsToggle");
const settingsPanel = document.getElementById("settingsPanel");
const recToggleBtn  = document.getElementById("recToggle");
const loopToggleBtn = document.getElementById("loopToggle");
const recStatusEl   = document.getElementById("recStatus");

document.getElementById("melodySideLabel").textContent = CFG.MELODY_SIDE;
document.getElementById("chordSideLabel").textContent =
  CFG.MELODY_SIDE === "right" ? "left" : "right";

// ---------------------------------------------------------------------------
// Mutable music state — key, scale, octave can all change at runtime
// ---------------------------------------------------------------------------
let currentKey            = CFG.KEY_ROOT;
let currentScaleIntervals = [...CFG.SCALE_INTERVALS];
let currentOctave         = CFG.MELODY_OCTAVE;

// ---------------------------------------------------------------------------
// Music theory — rebuilt whenever key/scale/octave changes
// ---------------------------------------------------------------------------
function buildScaleNotes() {
  const rootMidi = Tone.Frequency(currentKey + currentOctave).toMidi();
  const notes = [];
  for (let oct = 0; oct < CFG.MELODY_OCTAVES; oct++) {
    for (const interval of currentScaleIntervals) {
      notes.push(Tone.Frequency(rootMidi + interval + 12 * oct, "midi").toNote());
    }
  }
  return notes; // low → high
}

function buildChordNotes(semitones) {
  const rootMidi = Tone.Frequency(currentKey + CFG.CHORD_OCTAVE).toMidi();
  return semitones.map((s) => Tone.Frequency(rootMidi + s, "midi").toNote());
}

let scaleNotes = buildScaleNotes();

// ---------------------------------------------------------------------------
// Audio — all created inside the Start click (browser requires user gesture).
//
// Melody chain:     Synth → Filter → Chorus → Distortion → Reverb → output
// Chord chain:      PolySynth ──────────────────────────→ Reverb → output
// Loop melody:      Synth ──────────────────────────────→ Reverb → output  (quieter)
// Loop chord:       PolySynth ──────────────────────────→ Reverb → output  (quieter)
// Beat synths:      MembraneSynth / NoiseSynth / MetalSynth → output (dry)
// ---------------------------------------------------------------------------
let melodySynth, chordSynth, loopMelodySynth, loopChordSynth;
let melodyFilter, melodyChorus, melodyDistortion, reverb;
let kickSynth, snareSynth, hihatSynth;
let beatSequence, beatActive = false;

function setupAudio(cfg) {
  reverb = new Tone.Freeverb({ roomSize: cfg.REVERB_ROOM_SIZE, dampening: 3500 }).toDestination();
  reverb.wet.value = cfg.MELODY_REVERB_WET_MIN;

  // Melody effects chain (driven by index-finger angle each frame)
  melodyDistortion = new Tone.Distortion(0).connect(reverb);
  melodyChorus     = new Tone.Chorus(3, 2.5, 0.4).connect(melodyDistortion).start();
  melodyFilter     = new Tone.Filter(cfg.MELODY_FILTER_FREQ_MAX, "lowpass").connect(melodyChorus);

  melodySynth = new Tone.Synth({
    oscillator: { type: "fatsawtooth", count: 3, spread: 25 },
    envelope: {
      attack:  cfg.MELODY_ATTACK_S,
      decay:   0.1,
      sustain: 0.9,
      release: cfg.MELODY_RELEASE_S,
    },
  }).connect(melodyFilter);
  melodySynth.volume.value = cfg.MELODY_VOLUME_DB;

  chordSynth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "sine" },
    envelope: { attack: 0.5, decay: 0.2, sustain: 0.85, release: 2.5 },
  }).connect(reverb);
  chordSynth.volume.value = cfg.CHORD_VOLUME_DB;

  // Loop synths — same timbres at lower volume so they sit behind live playing
  loopMelodySynth = new Tone.Synth({
    oscillator: { type: "fatsawtooth", count: 3, spread: 25 },
    envelope: {
      attack:  cfg.MELODY_ATTACK_S,
      decay:   0.1,
      sustain: 0.9,
      release: cfg.MELODY_RELEASE_S,
    },
  }).connect(melodyFilter);
  loopMelodySynth.volume.value = cfg.LOOP_MELODY_VOLUME_DB;

  loopChordSynth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "sine" },
    envelope: { attack: 0.5, decay: 0.2, sustain: 0.85, release: 2.5 },
  }).connect(reverb);
  loopChordSynth.volume.value = cfg.LOOP_CHORD_VOLUME_DB;

  // Beat synths (dry — go straight to destination)
  kickSynth = new Tone.MembraneSynth({
    pitchDecay: 0.08,
    octaves: 8,
    envelope: { attack: 0.001, decay: 0.25, sustain: 0, release: 0.1 },
  }).toDestination();
  kickSynth.volume.value = cfg.BEAT_KICK_VOLUME_DB;

  snareSynth = new Tone.NoiseSynth({
    noise: { type: "white" },
    envelope: { attack: 0.001, decay: 0.15, sustain: 0, release: 0.05 },
  }).toDestination();
  snareSynth.volume.value = cfg.BEAT_SNARE_VOLUME_DB;

  hihatSynth = new Tone.MetalSynth({
    frequency: 400, harmonicity: 5.1, modulationIndex: 32,
    resonance: 4000, octaves: 1.5,
    envelope: { attack: 0.001, decay: 0.06, release: 0.01 },
  }).toDestination();
  hihatSynth.volume.value = cfg.BEAT_HIHAT_VOLUME_DB;

  // 16-step beat sequence
  Tone.getTransport().bpm.value = cfg.BEAT_BPM;
  beatSequence = new Tone.Sequence(
    (time, step) => {
      if (cfg.BEAT_PATTERN_KICK[step])  kickSynth.triggerAttackRelease("C1", "8n", time);
      if (cfg.BEAT_PATTERN_SNARE[step]) snareSynth.triggerAttackRelease("16n", time);
      if (cfg.BEAT_PATTERN_HIHAT[step]) hihatSynth.triggerAttackRelease("C5", "32n", time);
      // Step indicator — schedule DOM update slightly after the audio time
      Tone.getDraw().schedule(() => { highlightStep(step); }, time);
    },
    [...Array(cfg.BEAT_PATTERN_KICK.length).keys()],
    "16n"
  );
}

// ---------------------------------------------------------------------------
// Landmark helpers
// ---------------------------------------------------------------------------
const FINGERS = {
  index:  { tip: 8,  pip: 6  },
  middle: { tip: 12, pip: 10 },
  ring:   { tip: 16, pip: 14 },
  pinky:  { tip: 20, pip: 18 },
};

const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17],
];

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function isExtended(lm, finger, margin) {
  return lm[finger.tip].y < lm[finger.pip].y - margin;
}

function countExtendedFingers(lm) {
  let n = 0;
  for (const finger of Object.values(FINGERS)) {
    if (isExtended(lm, finger, CFG.FINGER_CURL_MARGIN)) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Scale / key / octave — rebuild notes and ladder
// ---------------------------------------------------------------------------
function updateScaleNotes() {
  scaleNotes = buildScaleNotes();
  buildLadder();
  octaveDisplay.textContent = "oct " + currentOctave;
}

function setScale(name) {
  currentScaleIntervals = [...CFG.SCALE_OPTIONS[name]];
  if (melodyState.active) resetMelodyHand();
  updateScaleNotes();
  document.querySelectorAll("#scaleButtons .pill-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.scale === name);
  });
}

function setKey(root) {
  currentKey = root;
  if (melodyState.active) resetMelodyHand();
  // Re-voice active chord in the new key
  if (chordState.activeCount > 0 && !chordState.locked) {
    const def = CFG.CHORD_PROGRESSION[String(chordState.activeCount)];
    if (def) {
      chordSynth.triggerRelease(chordState.activeNotes);
      const notes = buildChordNotes(def.semitones);
      chordSynth.triggerAttack(notes);
      chordState.activeNotes = notes;
      chordNotesEl.textContent = notes.join(" · ");
    }
  }
  updateScaleNotes();
  document.querySelectorAll("#keyButtons .pill-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.key === root);
  });
}

function shiftOctave() {
  currentOctave++;
  if (currentOctave > CFG.MELODY_OCTAVE_MAX) currentOctave = CFG.MELODY_OCTAVE_MIN;
  if (melodyState.active) {
    melodySynth.triggerRelease(Tone.now());
    melodyState.active      = false;
    melodyState.currentNote = null;
  }
  clearHoverRung();
  updateScaleNotes();
}

// ---------------------------------------------------------------------------
// Melody hand — theremin-style continuous synth
// ---------------------------------------------------------------------------
const melodyState = {
  active:         false,
  currentNote:    null,
  smoothedHeight: null,
  smoothedAngle:  null,
  fistFrames:     0,      // consecutive frames with 0 extended fingers
  fistTriggered:  false,  // whether this fist hold already fired the octave shift
};

// Tilt of the index finger from vertical.
function indexFingerAngle(lm) {
  const dx = lm[8].x - lm[5].x;
  const dy = lm[5].y - lm[8].y;
  const angle = Math.atan2(Math.abs(dx), Math.max(dy, 0.001));
  return clamp(angle / (Math.PI / 2), 0, 1);
}

function heightToScaleIndex(y) {
  const top = CFG.MELODY_RANGE_TOP_NORM, bot = CFG.MELODY_RANGE_BOTTOM_NORM;
  const t = clamp((y - top) / (bot - top), 0, 1);
  return clamp(Math.round((1 - t) * (scaleNotes.length - 1)), 0, scaleNotes.length - 1);
}

function applyAngleEffects(angle) {
  const freq = CFG.MELODY_FILTER_FREQ_MAX -
    angle * (CFG.MELODY_FILTER_FREQ_MAX - CFG.MELODY_FILTER_FREQ_MIN);
  melodyFilter.frequency.rampTo(freq, 0.1);
  melodyDistortion.distortion = angle * CFG.MELODY_DISTORTION_MAX;
  const wet = CFG.MELODY_REVERB_WET_MIN +
    angle * (CFG.MELODY_REVERB_WET_MAX - CFG.MELODY_REVERB_WET_MIN);
  reverb.wet.rampTo(wet, 0.1);
}

function updateMelodyHand(lm) {
  // Fist detection for octave jump — if all 4 fingers curled, hold to shift octave
  const extCount = countExtendedFingers(lm);
  if (extCount === 0) {
    melodyState.fistFrames++;
    if (melodyState.fistFrames >= CFG.MELODY_FIST_DEBOUNCE_FRAMES && !melodyState.fistTriggered) {
      melodyState.fistTriggered = true;
      shiftOctave();
    }
    // Hold last note while fist is held — don't update pitch or effects
    return;
  }
  // Fingers extended — reset fist counters
  melodyState.fistFrames    = 0;
  melodyState.fistTriggered = false;

  // Smooth index fingertip height → note index
  const ah = CFG.MELODY_POSITION_SMOOTHING;
  const rawY = lm[8].y;
  melodyState.smoothedHeight = melodyState.smoothedHeight === null
    ? rawY
    : ah * melodyState.smoothedHeight + (1 - ah) * rawY;

  const targetIdx  = heightToScaleIndex(melodyState.smoothedHeight);
  const targetNote = scaleNotes[targetIdx];
  hoverRung(targetIdx);

  // Smooth finger angle → effects
  const aa = CFG.MELODY_ANGLE_SMOOTHING;
  const rawAngle = indexFingerAngle(lm);
  melodyState.smoothedAngle = melodyState.smoothedAngle === null
    ? rawAngle
    : aa * melodyState.smoothedAngle + (1 - aa) * rawAngle;
  applyAngleEffects(melodyState.smoothedAngle);

  if (!melodyState.active) {
    // Hand just entered frame — velocity from entry height (low y = high = soft)
    const vel = clamp(
      CFG.MELODY_VELOCITY_MAX - lm[8].y * (CFG.MELODY_VELOCITY_MAX - CFG.MELODY_VELOCITY_MIN),
      CFG.MELODY_VELOCITY_MIN,
      CFG.MELODY_VELOCITY_MAX
    );
    melodySynth.triggerAttack(targetNote, Tone.now(), vel);
    melodyState.active      = true;
    melodyState.currentNote = targetNote;
    flashRung(targetIdx);
    recordEvent({ type: "melody-on", note: targetNote, vel });
  } else if (targetNote !== melodyState.currentNote) {
    // Pitch shifted — glide without re-triggering the envelope
    melodySynth.frequency.rampTo(
      Tone.Frequency(targetNote).toFrequency(),
      CFG.MELODY_GLIDE_S
    );
    melodyState.currentNote = targetNote;
    flashRung(targetIdx);
    recordEvent({ type: "melody-note", note: targetNote });
  }
}

function resetMelodyHand() {
  if (melodyState.active) {
    melodySynth.triggerRelease(Tone.now());
    recordEvent({ type: "melody-off" });
    melodyState.active = false;
  }
  melodyState.smoothedHeight = null;
  melodyState.smoothedAngle  = null;
  melodyState.currentNote    = null;
  melodyState.fistFrames     = 0;
  melodyState.fistTriggered  = false;
  clearHoverRung();
}

// ---------------------------------------------------------------------------
// Chord hand — debounced finger count → sustained PolySynth chord
// ---------------------------------------------------------------------------
const chordState = {
  pendingCount: 0,
  stableFrames: 0,
  activeCount:  -1,
  activeNotes:  [],
  locked:       false, // true while pinch is held
};

function updateChordHand(lm) {
  if (lm) {
    // Pinch detection: thumb tip (lm[4]) ↔ index tip (lm[8])
    const pinchDist = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y);
    const isPinching = pinchDist < CFG.CHORD_PINCH_THRESHOLD;

    if (isPinching && !chordState.locked) {
      chordState.locked = true;
      chordLockEl.classList.remove("hidden");
    } else if (!isPinching && chordState.locked) {
      chordState.locked = false;
      chordLockEl.classList.add("hidden");
    }

    // While chord is locked, don't let debounce or finger count change it
    if (chordState.locked) return;
  } else if (chordState.locked) {
    // Hand left frame while locked — keep the chord, clear lock indicator
    chordState.locked = false;
    chordLockEl.classList.add("hidden");
    return;
  }

  const count = lm ? countExtendedFingers(lm) : 0;
  if (count === chordState.pendingCount) {
    chordState.stableFrames++;
  } else {
    chordState.pendingCount = count;
    chordState.stableFrames = 1;
  }
  if (
    chordState.stableFrames >= CFG.CHORD_DEBOUNCE_FRAMES &&
    chordState.pendingCount !== chordState.activeCount
  ) {
    chordState.activeCount = chordState.pendingCount;
    applyChord(chordState.activeCount);
  }
}

function applyChord(count) {
  if (chordState.activeNotes.length) {
    chordSynth.triggerRelease(chordState.activeNotes);
    recordEvent({ type: "chord-off", notes: chordState.activeNotes });
    chordState.activeNotes = [];
  }
  const def = CFG.CHORD_PROGRESSION[String(count)];
  if (!def) {
    chordNameEl.textContent  = "—";
    chordNotesEl.textContent = "hold up fingers on your chord hand";
    return;
  }
  const notes = buildChordNotes(def.semitones);
  chordSynth.triggerAttack(notes);
  chordState.activeNotes   = notes;
  chordNameEl.textContent  = def.name;
  chordNotesEl.textContent = notes.join(" · ");
  chordNameEl.classList.remove("struck");
  requestAnimationFrame(() => chordNameEl.classList.add("struck"));
  recordEvent({ type: "chord-on", notes });
}

// ---------------------------------------------------------------------------
// Scale ladder UI
// ---------------------------------------------------------------------------
const rungEls = [];

function buildLadder() {
  rungEls.length = 0;
  ladderEl.innerHTML = "";
  scaleNotes.forEach((note) => {
    const rung = document.createElement("div");
    rung.className = "rung";
    rung.innerHTML = `<span class="dot"></span><span class="bar"></span><span>${note}</span>`;
    ladderEl.appendChild(rung);
    rungEls.push(rung);
  });
}
buildLadder();

function flashRung(index) {
  const el = rungEls[index];
  if (!el) return;
  el.classList.add("active");
  setTimeout(() => el.classList.remove("active"), 180);
}

let hoverRungEl = null;
function hoverRung(index) {
  const el = rungEls[index];
  if (el === hoverRungEl) return;
  if (hoverRungEl) hoverRungEl.classList.remove("hover");
  hoverRungEl = el || null;
  if (hoverRungEl) hoverRungEl.classList.add("hover");
}
function clearHoverRung() {
  if (hoverRungEl) hoverRungEl.classList.remove("hover");
  hoverRungEl = null;
}

// ---------------------------------------------------------------------------
// Beat step indicator
// ---------------------------------------------------------------------------
const stepCells = [];

function buildStepGrid() {
  stepGridEl.innerHTML = "";
  stepCells.length = 0;
  const kick  = CFG.BEAT_PATTERN_KICK;
  const snare = CFG.BEAT_PATTERN_SNARE;
  const hihat = CFG.BEAT_PATTERN_HIHAT;
  for (let i = 0; i < 16; i++) {
    const cell = document.createElement("div");
    cell.className = "step-cell";
    if (kick[i] || snare[i] || hihat[i]) cell.classList.add("has-hit");
    stepGridEl.appendChild(cell);
    stepCells.push(cell);
  }
}
buildStepGrid();

let litStepIndex = -1;
function highlightStep(step) {
  if (litStepIndex >= 0 && stepCells[litStepIndex]) {
    stepCells[litStepIndex].classList.remove("step-lit");
  }
  litStepIndex = step;
  if (stepCells[step]) stepCells[step].classList.add("step-lit");
}

// ---------------------------------------------------------------------------
// BPM slider
// ---------------------------------------------------------------------------
function initBpmSlider() {
  bpmSlider.value = CFG.BEAT_BPM;
  bpmDisplay.textContent = CFG.BEAT_BPM;
  bpmSlider.addEventListener("input", () => {
    const bpm = Number(bpmSlider.value);
    Tone.getTransport().bpm.value = bpm;
    bpmDisplay.textContent = bpm;
  });
}

// ---------------------------------------------------------------------------
// Beat cycle toggle
// ---------------------------------------------------------------------------
function toggleBeat() {
  beatActive = !beatActive;
  if (beatActive) {
    beatSequence.start(0);
    if (Tone.getTransport().state !== "started") Tone.getTransport().start();
    beatToggleBtn.classList.add("beat-on");
    beatToggleBtn.textContent = "■ beat";
  } else {
    beatSequence.stop();
    // Only stop transport if looper isn't also running
    if (!recState.playing) Tone.getTransport().stop();
    stepCells.forEach((c) => c.classList.remove("step-lit"));
    litStepIndex = -1;
    beatToggleBtn.classList.remove("beat-on");
    beatToggleBtn.textContent = "▶ beat";
  }
}
beatToggleBtn.addEventListener("click", toggleBeat);

// ---------------------------------------------------------------------------
// Scale & key buttons
// ---------------------------------------------------------------------------
function initScaleKeyButtons() {
  // Key buttons
  for (const key of CFG.KEY_OPTIONS) {
    const btn = document.createElement("button");
    btn.className = "pill-btn" + (key === currentKey ? " active" : "");
    btn.textContent = key;
    btn.dataset.key = key;
    btn.addEventListener("click", () => setKey(key));
    keyButtonsEl.appendChild(btn);
  }

  // Scale buttons
  for (const [name] of Object.entries(CFG.SCALE_OPTIONS)) {
    const btn = document.createElement("button");
    const label = name.replace("-", " ");
    btn.className = "pill-btn" + (name === CFG.SCALE_DEFAULT ? " active" : "");
    btn.textContent = label;
    btn.dataset.scale = name;
    btn.addEventListener("click", () => setScale(name));
    scaleButtonsEl.appendChild(btn);
  }
}

// ---------------------------------------------------------------------------
// Live settings panel
// ---------------------------------------------------------------------------
function initSettingsPanel() {
  settingsToggle.addEventListener("click", () => {
    const open = settingsPanel.classList.toggle("hidden");
    settingsToggle.classList.toggle("active", !open);
  });

  // Map: slider id → { cfgKey, apply }
  // apply(val) pushes the change to the live audio node (if needed)
  const sliders = [
    { id: "s-pos-smooth", key: "MELODY_POSITION_SMOOTHING" },
    { id: "s-glide",      key: "MELODY_GLIDE_S" },
    { id: "s-ang-smooth", key: "MELODY_ANGLE_SMOOTHING" },
    {
      id: "s-filter-lo", key: "MELODY_FILTER_FREQ_MIN",
      apply: () => { /* used each frame in applyAngleEffects */ },
    },
    {
      id: "s-filter-hi", key: "MELODY_FILTER_FREQ_MAX",
      apply: (v) => melodyFilter && melodyFilter.frequency.rampTo(v, 0.1),
    },
    {
      id: "s-dist", key: "MELODY_DISTORTION_MAX",
      apply: () => { /* used each frame */ },
    },
    { id: "s-rev-min", key: "MELODY_REVERB_WET_MIN" },
    { id: "s-rev-max", key: "MELODY_REVERB_WET_MAX" },
    {
      id: "s-room", key: "REVERB_ROOM_SIZE",
      apply: (v) => reverb && (reverb.roomSize.value = v),
    },
    { id: "s-chord-db", key: "CHORD_DEBOUNCE_FRAMES" },
  ];

  for (const { id, key, apply } of sliders) {
    const el = document.getElementById(id);
    if (!el) continue;
    el.value = CFG[key];
    el.addEventListener("input", () => {
      const v = Number(el.value);
      CFG[key] = v;
      if (apply) apply(v);
    });
  }
}

// ---------------------------------------------------------------------------
// Session looper — records note events and plays them back on loop synths
// ---------------------------------------------------------------------------
const recState = {
  recording: false,
  playing:   false,
  events:    [],
  startTime: 0,  // Tone.now() at recording start
  duration:  0,  // length of the recorded phrase
  part:      null,
};

function recordEvent(ev) {
  if (!recState.recording) return;
  recState.events.push({ ...ev, time: Tone.now() - recState.startTime });
}

function toggleRecord() {
  if (!recState.recording) {
    // Start recording
    recState.recording = true;
    recState.events    = [];
    recState.startTime = Tone.now();
    recToggleBtn.textContent = "⏹ stop";
    recToggleBtn.classList.add("recording");
    recStatusEl.textContent = "recording…";
    loopToggleBtn.disabled = true;
  } else {
    // Stop recording
    recState.duration  = Tone.now() - recState.startTime;
    recState.recording = false;
    recToggleBtn.textContent = "⏺ rec";
    recToggleBtn.classList.remove("recording");
    const secs = recState.duration.toFixed(1);
    recStatusEl.textContent = recState.events.length > 0
      ? `${recState.events.length} events · ${secs}s`
      : "nothing recorded";
    loopToggleBtn.disabled = recState.events.length === 0;
  }
}

function toggleLoop() {
  if (!recState.playing) {
    startLoop();
  } else {
    stopLoop();
  }
}

function startLoop() {
  if (recState.events.length === 0 || recState.duration <= 0) return;
  recState.playing = true;
  loopToggleBtn.textContent = "⏹ loop";
  loopToggleBtn.classList.add("looping");
  recStatusEl.textContent = "looping…";

  // Build events for Tone.Part — times are relative to loop start
  const partEvents = recState.events.map((ev) => ({ ...ev }));

  recState.part = new Tone.Part((time, ev) => {
    if (ev.type === "melody-on") {
      loopMelodySynth.triggerAttack(ev.note, time, ev.vel ?? 0.7);
    } else if (ev.type === "melody-note") {
      loopMelodySynth.frequency.rampTo(
        Tone.Frequency(ev.note).toFrequency(),
        CFG.MELODY_GLIDE_S,
        time
      );
    } else if (ev.type === "melody-off") {
      loopMelodySynth.triggerRelease(time);
    } else if (ev.type === "chord-on") {
      loopChordSynth.triggerAttack(ev.notes, time);
    } else if (ev.type === "chord-off") {
      loopChordSynth.triggerRelease(ev.notes, time);
    }
  }, partEvents);

  recState.part.loop    = true;
  recState.part.loopEnd = recState.duration;
  recState.part.start(0);

  if (Tone.getTransport().state !== "started") Tone.getTransport().start();
}

function stopLoop() {
  recState.playing = false;
  loopToggleBtn.textContent = "⏵ loop";
  loopToggleBtn.classList.remove("looping");
  const secs = recState.duration.toFixed(1);
  recStatusEl.textContent = `${recState.events.length} events · ${secs}s`;

  if (recState.part) {
    recState.part.stop();
    recState.part.dispose();
    recState.part = null;
  }
  // Release any notes the loop synths might be holding
  loopMelodySynth && loopMelodySynth.triggerRelease(Tone.now());
  loopChordSynth  && loopChordSynth.releaseAll();

  if (!beatActive) Tone.getTransport().stop();
}

recToggleBtn.addEventListener("click", toggleRecord);
loopToggleBtn.addEventListener("click", toggleLoop);

// ---------------------------------------------------------------------------
// MediaPipe HandLandmarker
// ---------------------------------------------------------------------------
let handLandmarker;

async function setupHandLandmarker() {
  const vision = await FilesetResolver.forVisionTasks(
    "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm"
  );
  handLandmarker = await HandLandmarker.createFromOptions(vision, {
    baseOptions: {
      modelAssetPath:
        "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
      delegate: "GPU",
    },
    numHands: 2,
    runningMode: "VIDEO",
  });
}

// Raw landmark x < 0.5 → camera-left → screen-right (CSS mirror flips it).
function screenSideOf(lm) {
  return lm[0].x < 0.5 ? "right" : "left";
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------
function drawHand(lm, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  for (const [a, b] of HAND_CONNECTIONS) {
    ctx.moveTo(lm[a].x * canvas.width, lm[a].y * canvas.height);
    ctx.lineTo(lm[b].x * canvas.width, lm[b].y * canvas.height);
  }
  ctx.stroke();
  ctx.fillStyle = color;
  for (const p of lm) {
    ctx.beginPath();
    ctx.arc(p.x * canvas.width, p.y * canvas.height, 3, 0, Math.PI * 2);
    ctx.fill();
  }
}

// ---------------------------------------------------------------------------
// Main render loop
// ---------------------------------------------------------------------------
let melodyHandSeen = false;

function processResult(result) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const hands = result.landmarks.map((lm) => ({ lm, side: screenSideOf(lm) }));
  const melodyHand = hands.find((h) => h.side === CFG.MELODY_SIDE);
  const chordHand  = hands.find((h) => h.side !== CFG.MELODY_SIDE);

  if (melodyHand) {
    updateMelodyHand(melodyHand.lm);
    drawHand(melodyHand.lm, "#e8a23d");
  } else if (melodyHandSeen) {
    resetMelodyHand();
  }
  melodyHandSeen = !!melodyHand;

  if (chordHand) {
    updateChordHand(chordHand.lm);
    drawHand(chordHand.lm, "#4fd1c5");
  } else {
    updateChordHand(null);
  }

  if (melodyHand && chordHand)
    statusText.textContent = "melody + chords live";
  else if (melodyHand)
    statusText.textContent = "melody hand locked — show your other hand for chords";
  else if (chordHand)
    statusText.textContent = "chord hand locked — show your melody hand for notes";
  else
    statusText.textContent = "no hands detected — show your hands to the camera";
}

let lastVideoTime = -1;
function renderLoop() {
  if (video.readyState >= 2 && video.currentTime !== lastVideoTime) {
    lastVideoTime = video.currentTime;
    processResult(handLandmarker.detectForVideo(video, performance.now()));
  }
  requestAnimationFrame(renderLoop);
}

// ---------------------------------------------------------------------------
// Start flow — camera + audio context must start inside a user gesture.
// ---------------------------------------------------------------------------
startButton.addEventListener("click", async () => {
  startButton.disabled = true;
  startButton.textContent = "loading…";
  try {
    await Tone.start();
    setupAudio(CFG);

    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: CFG.CAMERA_WIDTH },
        height: { ideal: CFG.CAMERA_HEIGHT },
        facingMode: "user",
      },
      audio: false,
    });
    video.srcObject = stream;
    await new Promise((resolve) => (video.onloadedmetadata = resolve));
    await video.play();
    canvas.width  = video.videoWidth;
    canvas.height = video.videoHeight;

    await setupHandLandmarker();
    startOverlay.classList.add("hidden");
    statusText.textContent = "no hands detected yet — show your hands";
    requestAnimationFrame(renderLoop);
  } catch (err) {
    console.error(err);
    statusText.textContent = "could not start: " + err.message;
    startButton.disabled = false;
    startButton.textContent = "Start jamming";
  }
});

// ---------------------------------------------------------------------------
// Init UI components (safe to call before audio starts)
// ---------------------------------------------------------------------------
initScaleKeyButtons();
initBpmSlider();
initSettingsPanel();
octaveDisplay.textContent = "oct " + currentOctave;
