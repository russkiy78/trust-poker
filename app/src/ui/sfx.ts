// SPDX-License-Identifier: MIT OR Apache-2.0
// Table sound effects (CLIENT.md §4 "Sounds"), synthesized with the Web Audio API: no audio files,
// nothing third-party. Which sound an update calls for is decided in `table/soundCues.ts`.
//
// Browsers let an AudioContext run only after a user gesture in the page: a context created
// earlier starts "suspended" and must be resumed from a click or key press (MDN, "Web Audio API
// best practices"). The context is therefore created or resumed on the first gesture in the window
// (`unlockAudio`), and sounds asked for before that are dropped rather than queued.

export type Cue = 'deal' | 'card' | 'check' | 'call' | 'raise' | 'allIn' | 'fold' | 'turn' | 'hurry' | 'win' | 'pot';

/** Seconds from the start of a cue to the start of the next one in the same batch. */
const GAP: Record<Cue, number> = {
  deal: 0.4,
  card: 0.11,
  check: 0.3,
  call: 0.25,
  raise: 0.35,
  allIn: 0.6,
  fold: 0.3,
  turn: 0.5,
  hurry: 0.4,
  win: 0.9,
  pot: 0.5,
};

const MASTER_GAIN = 0.7;

interface Out {
  ctx: BaseAudioContext;
  dest: AudioNode;
  noise: AudioBuffer;
}

function noiseBuffer(ctx: BaseAudioContext): AudioBuffer {
  const len = Math.floor(ctx.sampleRate * 0.5);
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

/** Exponential decay envelope from `peak` to silence over `dur` seconds, with a short attack. */
function envelope(o: Out, t: number, peak: number, dur: number, attack = 0.003): GainNode {
  const g = o.ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + dur);
  g.connect(o.dest);
  return g;
}

function tone(o: Out, t: number, freq: number, dur: number, peak: number, type: OscillatorType = 'sine', freqEnd?: number): void {
  const osc = o.ctx.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  if (freqEnd !== undefined) osc.frequency.exponentialRampToValueAtTime(freqEnd, t + dur);
  osc.connect(envelope(o, t, peak, dur));
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

function noise(o: Out, t: number, dur: number, peak: number, filter: BiquadFilterType, freq: number, q = 1, freqEnd?: number, attack = 0.002): void {
  const src = o.ctx.createBufferSource();
  src.buffer = o.noise;
  const f = o.ctx.createBiquadFilter();
  f.type = filter;
  f.Q.value = q;
  f.frequency.setValueAtTime(freq, t);
  if (freqEnd !== undefined) f.frequency.exponentialRampToValueAtTime(freqEnd, t + dur);
  src.connect(f);
  f.connect(envelope(o, t, peak, dur, attack));
  src.start(t, Math.random() * 0.3);
  src.stop(t + attack + dur + 0.05);
}

/** A card snapped onto the felt. */
function card(o: Out, t: number, peak = 1.2): void {
  noise(o, t, 0.045, peak, 'bandpass', 2600 + Math.random() * 600, 0.9);
  noise(o, t, 0.015, peak * 0.4, 'highpass', 6000);
}

/** One clay chip landing on others. */
function chip(o: Out, t: number, peak = 0.35): void {
  const f = 3000 + Math.random() * 1200;
  tone(o, t, f, 0.035, peak * 0.5, 'sine');
  tone(o, t, f * 1.47, 0.025, peak * 0.25, 'sine');
  noise(o, t, 0.012, peak * 0.6, 'bandpass', 5000, 1.5);
}

function chips(o: Out, t: number, count: number, spread: number, peak = 0.35): void {
  for (let i = 0; i < count; i++) chip(o, t + (i * spread) / Math.max(1, count - 1) + Math.random() * 0.012, peak * (0.8 + Math.random() * 0.3));
}

/** A knuckle on the table. */
function knock(o: Out, t: number): void {
  tone(o, t, 170, 0.09, 0.6, 'sine', 70);
  noise(o, t, 0.03, 0.2, 'lowpass', 900);
}

function render(o: Out, cue: Cue, t: number): void {
  switch (cue) {
    case 'card':
      card(o, t);
      return;
    case 'deal':
      for (let i = 0; i < 4; i++) card(o, t + i * 0.08, 0.8);
      return;
    case 'check':
      knock(o, t);
      knock(o, t + 0.12);
      return;
    case 'call':
      chips(o, t, 3, 0.1);
      return;
    case 'raise':
      chips(o, t, 5, 0.2, 0.4);
      return;
    case 'allIn':
      chips(o, t, 10, 0.45, 0.4);
      tone(o, t + 0.47, 95, 0.18, 0.5, 'sine', 50);
      return;
    case 'fold':
      noise(o, t, 0.26, 0.8, 'bandpass', 1800, 0.8, 400, 0.04);
      return;
    case 'turn':
      tone(o, t, 659.25, 0.7, 0.28);
      tone(o, t, 1318.5, 0.35, 0.06);
      tone(o, t + 0.14, 880, 0.8, 0.28);
      tone(o, t + 0.14, 1760, 0.4, 0.06);
      return;
    case 'hurry':
      tone(o, t, 1046.5, 0.08, 0.22, 'triangle');
      tone(o, t + 0.18, 1046.5, 0.08, 0.22, 'triangle');
      return;
    case 'win':
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
        tone(o, t + i * 0.09, f, 0.5, 0.18, 'triangle');
        tone(o, t + i * 0.09, f * 2, 0.25, 0.04);
      });
      chips(o, t + 0.35, 7, 0.4, 0.3);
      return;
    case 'pot':
      chips(o, t, 6, 0.35, 0.3);
      return;
  }
}

/** Schedules `cues` one after another on `ctx`, starting at `at` (seconds, context time). */
export function renderCues(ctx: BaseAudioContext, dest: AudioNode, cues: readonly Cue[], at: number): void {
  const o: Out = { ctx, dest, noise: noiseBuffer(ctx) };
  let t = at;
  for (const c of cues) {
    render(o, c, t);
    t += GAP[c];
  }
}

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

function audioContextClass(): typeof AudioContext | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
}

function context(): AudioContext | null {
  if (ctx) return ctx;
  const AC = audioContextClass();
  if (!AC) return null;
  try {
    ctx = new AC();
  } catch {
    return null;
  }
  // A compressor keeps overlapping sounds from clipping.
  const comp = ctx.createDynamicsCompressor();
  comp.connect(ctx.destination);
  master = ctx.createGain();
  master.gain.value = MASTER_GAIN;
  master.connect(comp);
  return ctx;
}

/** The page has had a user gesture (unknown in browsers without `navigator.userActivation`). */
function activated(): boolean {
  const ua = (globalThis.navigator as Navigator | undefined)?.userActivation;
  return ua ? ua.hasBeenActive : true;
}

/**
 * Creates or resumes the audio context on user gestures in this window, so later sounds can play.
 * Returns the cleanup.
 */
export function unlockAudio(): () => void {
  if (typeof window === 'undefined') return () => {};
  const on = () => {
    const c = context();
    if (c && c.state === 'suspended') void c.resume().catch(() => {});
  };
  const events = ['pointerdown', 'keydown', 'touchend'] as const;
  for (const e of events) window.addEventListener(e, on, { capture: true, passive: true });
  return () => {
    for (const e of events) window.removeEventListener(e, on, { capture: true });
  };
}

/** Plays `cues` one after another; silently does nothing where audio cannot run yet. */
export function playCues(cues: readonly Cue[]): void {
  if (cues.length === 0 || !activated()) return;
  const c = context();
  if (!c || !master) return;
  if (c.state === 'suspended') void c.resume().catch(() => {});
  if (c.state === 'closed') return;
  renderCues(c, master, cues, c.currentTime + 0.02);
}
