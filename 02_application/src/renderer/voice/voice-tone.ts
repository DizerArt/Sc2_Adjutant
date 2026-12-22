// Mono, in the model's sample rate. No game recordings, impulse responses
// or network services are involved. A zero mix bypasses the entire effect.
export function applyAdjutantTone(samples: Float32Array, sampleRate: number, mix: number): Float32Array {
  if (!(mix > 0) || !samples.length) return samples;
  const amount = Math.min(1, mix);
  const out = new Float32Array(samples.length);
  const filtered = new Float32Array(samples.length);
  const pole = (hz: number) => 1 - Math.exp(-2 * Math.PI * hz / sampleRate);
  const bass = pole(170), body = pole(1150), presence = pole(4300), treble = pole(7700);
  let low = 0, mid = 0, high = 0, air = 0, peak = 0;
  // Parallel, slightly detuned copies supply the synthetic harmonics. Each
  // pitch shifter crossfades two moving taps so the speech clock never drifts.
  const lower = harmonizer(filtered, sampleRate, -3.1, 0.040, 0.007);
  const upper = harmonizer(filtered, sampleRate, 1.85, 0.028, 0.013);
  const ring = 2 * Math.PI * 37 / sampleRate;
  const reflection = Math.round(sampleRate * 0.048);
  for (let i = 0; i < samples.length; i++) {
    const dry = samples[i];
    low += bass * (dry - low);
    mid += body * (dry - mid);
    high += presence * (dry - high);
    air += treble * (dry - air);
    const clarity = high - mid;
    filtered[i] = high - low;
    const direct = (air - low) * 0.70 + clarity * 0.44;
    const layers = lower(i) * 0.43 + upper(i) * 0.32
      + filtered[i] * Math.sin(i * ring) * 0.26
      + (i >= reflection ? filtered[i - reflection] * 0.17 : 0);
    const wet = Math.tanh((direct + layers) * 1.49) * 0.87;
    out[i] = dry + amount * (wet - dry);
    peak = Math.max(peak, Math.abs(out[i]));
  }
  if (peak > 0.96) {
    for (let i = 0; i < out.length; i++) out[i] *= 0.96 / peak;
  }
  return out;
}

function harmonizer(input: Float32Array, rate: number, semitones: number, windowSeconds: number, offsetSeconds: number) {
  const size = rate * windowSeconds;
  const offset = rate * offsetSeconds;
  const step = (1 - 2 ** (semitones / 12)) / size;
  function tap(position: number): number {
    if (position < 0) return 0;
    const index = Math.floor(position);
    return input[index] + (position - index) * (input[index + 1] - input[index]);
  }
  return (i: number) => {
    const phase = i * step - Math.floor(i * step);
    const gain = 0.5 - 0.5 * Math.cos(phase * 2 * Math.PI);
    const otherPhase = phase < 0.5 ? phase + 0.5 : phase - 0.5;
    return tap(i - offset - size * phase) * gain + tap(i - offset - size * otherPhase) * (1 - gain);
  };
}
