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
//                  Synth sustains while the hand is in frame; fades slowly out
//                  (via release envelope) when the hand leaves.
//   Chord hand   — finger count (0–4, thumb excluded) selects a sustained chord.
//                  Debounced so flickery poses don't cause rapid chord churn.
//   Beat cycle   — optional 16-step drum machine, toggled by the ▶ beat button.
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
const beatToggleBtn = document.getElementById("beatToggle");

document.getElementById("melodySideLabel").textContent = CFG.MELODY_SIDE;
document.getElementById("chordSideLabel").textContent =
  CFG.MELODY_SIDE === "right" ? "left" : "right";

// ---------------------------------------------------------------------------
// Music theory — built once from CONFIG
// ---------------------------------------------------------------------------
function buildScaleNotes(cfg) {
  const rootMidi = Tone.Frequency(cfg.KEY_ROOT + cfg.MELODY_OCTAVE).toMidi();
  const notes = [];
  for (let oct = 0; oct < cfg.MELODY_OCTAVES; oct++) {
    for (const interval of cfg.SCALE_INTERVALS) {
      notes.push(Tone.Frequency(rootMidi + interval + 12 * oct, "midi").toNote());
    }
  }
  return notes; // low → high
}

function buildChordNotes(cfg, semitones) {
  const rootMidi = Tone.Frequency(cfg.KEY_ROOT + cfg.CHORD_OCTAVE).toMidi();
  return semitones.map((s) => Tone.Frequency(rootMidi + s, "midi").toNote());
}

const scaleNotes = buildScaleNotes(CFG);

// ---------------------------------------------------------------------------
// Audio — all created inside the Start click (browser requires user gesture).
//
// Melody chain: Synth → Filter → Chorus → Distortion → Reverb → output
// Chord chain:  PolySynth ──────────────────────────→ Reverb → output
// Beat synths:  MembraneSynth / NoiseSynth / MetalSynth → output (dry)
// ---------------------------------------------------------------------------
let melodySynth, chordSynth;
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

  // Detuned fat-sawtooth pad — three slightly spread oscillators give that
  // thick French-electronica character without needing any external plugins.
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

  // Warm sine pad for chords — sits behind the melody, slow attack
  chordSynth = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "sine" },
    envelope: { attack: 0.5, decay: 0.2, sustain: 0.85, release: 2.5 },
  }).connect(reverb);
  chordSynth.volume.value = cfg.CHORD_VOLUME_DB;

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

  // 16-step beat sequence — step index (0–15) is the value passed to callback
  Tone.getTransport().bpm.value = cfg.BEAT_BPM;
  beatSequence = new Tone.Sequence(
    (time, step) => {
      if (cfg.BEAT_PATTERN_KICK[step])  kickSynth.triggerAttackRelease("C1", "8n", time);
      if (cfg.BEAT_PATTERN_SNARE[step]) snareSynth.triggerAttackRelease("16n", time);
      if (cfg.BEAT_PATTERN_HIHAT[step]) hihatSynth.triggerAttackRelease("C5", "32n", time);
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

// ---------------------------------------------------------------------------
// Melody hand — theremin-style continuous synth
// ---------------------------------------------------------------------------
const melodyState = {
  active:         false,  // whether the synth is currently in attack/sustain
  currentNote:    null,   // note string currently pitched to
  smoothedHeight: null,   // EMA of index fingertip y
  smoothedAngle:  null,   // EMA of index finger tilt (0 = up, 1 = horizontal)
};

// Tilt of the index finger from vertical.
// Uses tip (lm[8]) and MCP base (lm[5]). Returns 0 when pointing straight up,
// 1 when horizontal — independent of where in the frame the hand is.
function indexFingerAngle(lm) {
  const dx = lm[8].x - lm[5].x;
  const dy = lm[5].y - lm[8].y; // positive when tip is above base
  const angle = Math.atan2(Math.abs(dx), Math.max(dy, 0.001));
  return clamp(angle / (Math.PI / 2), 0, 1);
}

function heightToScaleIndex(y) {
  const top = CFG.MELODY_RANGE_TOP_NORM, bot = CFG.MELODY_RANGE_BOTTOM_NORM;
  const t = clamp((y - top) / (bot - top), 0, 1);
  return clamp(Math.round((1 - t) * (scaleNotes.length - 1)), 0, scaleNotes.length - 1);
}

// Apply the angle-driven effects every frame — filter, distortion, reverb all
// move together so that tilting the finger is one expressive gesture, not three.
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
    // Hand just entered frame — start sustaining
    melodySynth.triggerAttack(targetNote, Tone.now());
    melodyState.active      = true;
    melodyState.currentNote = targetNote;
    flashRung(targetIdx);
  } else if (targetNote !== melodyState.currentNote) {
    // Pitch shifted — glide without re-triggering the envelope
    melodySynth.frequency.rampTo(
      Tone.Frequency(targetNote).toFrequency(),
      CFG.MELODY_GLIDE_S
    );
    melodyState.currentNote = targetNote;
    flashRung(targetIdx);
  }
}

function resetMelodyHand() {
  if (melodyState.active) {
    melodySynth.triggerRelease(Tone.now()); // release envelope → slow fade
    melodyState.active = false;
  }
  melodyState.smoothedHeight = null;
  melodyState.smoothedAngle  = null;
  melodyState.currentNote    = null;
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
};

function countExtendedFingers(lm) {
  let n = 0;
  for (const finger of Object.values(FINGERS)) {
    if (isExtended(lm, finger, CFG.FINGER_CURL_MARGIN)) n++;
  }
  return n;
}

function updateChordHand(lm) {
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
    chordState.activeNotes = [];
  }
  const def = CFG.CHORD_PROGRESSION[String(count)];
  if (!def) {
    chordNameEl.textContent  = "—";
    chordNotesEl.textContent = "hold up fingers on your chord hand";
    return;
  }
  const notes = buildChordNotes(CFG, def.semitones);
  chordSynth.triggerAttack(notes);
  chordState.activeNotes   = notes;
  chordNameEl.textContent  = def.name;
  chordNotesEl.textContent = notes.join(" · ");
  chordNameEl.classList.remove("struck");
  requestAnimationFrame(() => chordNameEl.classList.add("struck"));
}

// ---------------------------------------------------------------------------
// Scale ladder UI
// ---------------------------------------------------------------------------
const rungEls = [];

function buildLadder() {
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
// Beat cycle toggle
// ---------------------------------------------------------------------------
function toggleBeat() {
  beatActive = !beatActive;
  if (beatActive) {
    beatSequence.start(0);
    Tone.getTransport().start();
    beatToggleBtn.classList.add("beat-on");
    beatToggleBtn.textContent = "■ beat";
  } else {
    beatSequence.stop();
    Tone.getTransport().stop();
    beatToggleBtn.classList.remove("beat-on");
    beatToggleBtn.textContent = "▶ beat";
  }
}
beatToggleBtn.addEventListener("click", toggleBeat);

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
