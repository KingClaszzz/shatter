// Every sound is synthesised with WebAudio, so there are no audio files to load.

let ctx: AudioContext | undefined;
let master: GainNode | undefined;
let noise: AudioBuffer | undefined;
let muted = localStorage.getItem("shatter:muted") === "1";
const listeners: ((m: boolean) => void)[] = [];

function ensure() {
  if (ctx) return ctx;
  ctx = new AudioContext();
  master = ctx.createGain();
  master.gain.value = muted ? 0 : 0.8;
  master.connect(ctx.destination);
  noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
  const d = noise.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  wind();
  return ctx;
}

/** Browsers only allow audio after a user gesture. */
export function unlockOnGesture() {
  const go = () => {
    ensure();
    if (ctx!.state === "suspended") ctx!.resume();
  };
  addEventListener("pointerdown", go, { once: false, passive: true });
  addEventListener("keydown", go, { once: false });
}

export const isMuted = () => muted;
export function onMuteChange(f: (m: boolean) => void) {
  listeners.push(f);
}
export function toggleMute() {
  muted = !muted;
  localStorage.setItem("shatter:muted", muted ? "1" : "0");
  if (master && ctx) master.gain.setTargetAtTime(muted ? 0 : 0.8, ctx.currentTime, 0.05);
  listeners.forEach((f) => f(muted));
}

const live = () => !!ctx && !muted && ctx.state === "running";

function noiseSource() {
  const s = ctx!.createBufferSource();
  s.buffer = noise!;
  s.loop = true;
  return s;
}

function env(gain: GainNode, t: number, peak: number, attack: number, decay: number) {
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(peak, t + attack);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
}

function wind() {
  const c = ctx!;
  const src = noiseSource();
  const bp = c.createBiquadFilter();
  bp.type = "bandpass";
  bp.frequency.value = 420;
  bp.Q.value = 0.6;
  const lfo = c.createOscillator();
  lfo.frequency.value = 0.07;
  const lfoGain = c.createGain();
  lfoGain.gain.value = 260;
  lfo.connect(lfoGain).connect(bp.frequency);
  const g = c.createGain();
  g.gain.value = 0.05;
  src.connect(bp).connect(g).connect(master!);
  src.start();
  lfo.start();
}

function tone(freq: number, t: number, dur: number, type: OscillatorType, peak: number, glideTo?: number) {
  const c = ctx!;
  const o = c.createOscillator();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  if (glideTo) o.frequency.exponentialRampToValueAtTime(glideTo, t + dur);
  const g = c.createGain();
  env(g, t, peak, 0.005, dur);
  o.connect(g).connect(master!);
  o.start(t);
  o.stop(t + dur + 0.05);
}

function burst(t: number, dur: number, peak: number, type: BiquadFilterType, freq: number, sweepTo?: number) {
  const c = ctx!;
  const src = noiseSource();
  const f = c.createBiquadFilter();
  f.type = type;
  f.frequency.setValueAtTime(freq, t);
  if (sweepTo) f.frequency.exponentialRampToValueAtTime(sweepTo, t + dur);
  const g = c.createGain();
  env(g, t, peak, 0.01, dur);
  src.connect(f).connect(g).connect(master!);
  src.start(t, Math.random());
  src.stop(t + dur + 0.05);
}

export function jump() {
  if (!live()) return;
  burst(ctx!.currentTime, 0.3, 0.25, "bandpass", 400, 1800);
}

/** One groan of stressed glass. Called repeatedly while the KMS decrypts. */
export function creak() {
  if (!live()) return;
  const c = ctx!;
  const t = c.currentTime;
  const o = c.createOscillator();
  o.type = "sawtooth";
  const base = 70 + Math.random() * 60;
  o.frequency.setValueAtTime(base, t);
  o.frequency.linearRampToValueAtTime(base * (0.8 + Math.random() * 0.5), t + 0.35);
  const lp = c.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = 600;
  lp.Q.value = 8;
  const g = c.createGain();
  env(g, t, 0.12, 0.04, 0.4);
  o.connect(lp).connect(g).connect(master!);
  o.start(t);
  o.stop(t + 0.5);
  if (Math.random() < 0.5) tone(2400 + Math.random() * 2000, t + Math.random() * 0.2, 0.06, "sine", 0.04);
}

export function land() {
  if (!live()) return;
  const t = ctx!.currentTime;
  tone(140, t, 0.18, "sine", 0.5, 50);
  tone(3200, t + 0.01, 0.12, "sine", 0.05);
  tone(4100, t + 0.03, 0.1, "sine", 0.035);
}

export function shatter() {
  if (!live()) return;
  const t = ctx!.currentTime;
  burst(t, 0.9, 0.7, "highpass", 2500);
  burst(t, 0.25, 0.6, "lowpass", 900);
  for (let i = 0; i < 16; i++) tone(2500 + Math.random() * 4500, t + Math.random() * 0.7, 0.15 + Math.random() * 0.2, "sine", 0.06);
  // The drop.
  tone(320, t + 0.15, 1.4, "triangle", 0.15, 60);
}

export function cheer() {
  if (!live()) return;
  const t = ctx!.currentTime;
  [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, t + i * 0.11, 0.45, "triangle", 0.18));
  burst(t + 0.4, 1.2, 0.08, "highpass", 4000);
}

export function scout() {
  if (!live()) return;
  const t = ctx!.currentTime;
  [1318.5, 1760, 2349.3].forEach((f, i) => tone(f, t + i * 0.09, 0.6, "sine", 0.08));
}

export function click() {
  if (!live()) return;
  tone(900, ctx!.currentTime, 0.05, "square", 0.03);
}
