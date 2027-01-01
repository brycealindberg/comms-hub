/** Generate short WAV samples locally so preview playback, seeking and downloads work offline. */
export function demoAudio(
  turns: readonly { start: number; end: number; speaker: string }[],
  speaker?: string,
): Blob {
  const rate = 8000;
  const samples = (turns.at(-1)?.end ?? 0) * rate;
  const bytes = new Uint8Array(44 + samples);
  const view = new DataView(bytes.buffer);
  const write = (offset: number, tag: string) => bytes.set(new TextEncoder().encode(tag), offset);
  write(0, "RIFF");
  view.setUint32(4, 36 + samples, true);
  write(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  write(36, "data");
  view.setUint32(40, samples, true);
  bytes.fill(128, 44);
  for (const turn of turns) {
    if (speaker && turn.speaker !== speaker) continue;
    const frequency = turn.speaker === turns[0]?.speaker ? 330 : 220;
    const start = turn.start * rate;
    const length = (turn.end - turn.start) * rate;
    for (let i = 0; i < length; i++) {
      const t = i / rate;
      const envelope = Math.sin((Math.PI * i) / length) * Math.sin(4 * Math.PI * t) ** 2;
      bytes[44 + start + i] = 128 + 12 * envelope * Math.sin(2 * Math.PI * frequency * t);
    }
  }
  return new Blob([bytes], { type: "audio/wav" });
}
