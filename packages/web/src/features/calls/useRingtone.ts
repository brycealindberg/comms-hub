import { useEffect, useRef, useState } from "react";

export function useRingtone(ringing: boolean) {
  const context = useRef<AudioContext | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [blocked, setBlocked] = useState(false);

  useEffect(
    () => () => {
      void context.current?.close().catch(() => {});
      context.current = null;
    },
    [],
  );

  async function toggle() {
    setBlocked(false);
    if (enabled) {
      setEnabled(false);
      return;
    }
    try {
      const audio = (context.current ??= new AudioContext());
      await audio.resume();
      setEnabled(audio.state === "running");
    } catch {
      setBlocked(true);
    }
  }

  useEffect(() => {
    const audio = context.current;
    if (!enabled || !ringing || !audio) return;
    const gain = audio.createGain();
    gain.connect(audio.destination);
    function pulse() {
      if (!audio || audio.state !== "running") return;
      const tone = audio.createOscillator();
      tone.frequency.value = 480;
      tone.connect(gain);
      const now = audio.currentTime;
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(0.045, now + 0.04);
      gain.gain.linearRampToValueAtTime(0, now + 0.65);
      tone.start(now);
      tone.stop(now + 0.65);
    }
    pulse();
    const timer = window.setInterval(pulse, 3000);
    return () => {
      window.clearInterval(timer);
      gain.disconnect();
    };
  }, [enabled, ringing]);

  return { enabled, blocked, toggle };
}
