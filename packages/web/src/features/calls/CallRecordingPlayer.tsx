import { useEffect, useMemo, useRef, useState } from "react";
import { AudioLines, Check, Copy, Download, Pause, Play, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { recordingObjectUrl } from "./api.ts";
import { CallSelect } from "./CallSelect.tsx";
import { activeTurnIndex, formatCallTime, recordingTime, trackTime } from "./timing.ts";
import type { CallRecord, CallsApiClient, CallTrack } from "./types.ts";

interface PlayerProps {
  call: CallRecord;
  client: Pick<CallsApiClient, "getTrack" | "getAudioBlobUrl">;
}

export function CallRecordingPlayer(props: PlayerProps) {
  return <Player key={props.call.id} {...props} />;
}

const speeds = ["1", "1.25", "1.5", "2"].map((value) => ({ value, label: value + "×" }));

function trackLabel(track: CallTrack) {
  return track.name === "call.ogg"
    ? "Mixed"
    : track.speaker || (track.name === "remote.ogg" ? "Speaker A" : "Speaker B");
}

function Player({ call, client }: PlayerProps) {
  const tracks = call.tracks ?? [];
  const [selected, setSelected] = useState<CallTrack["name"]>("call.ogg");
  const track = tracks.find((track) => track.name === selected) ?? tracks[0];
  const name = track?.name;
  const offsetMs = track?.startedAtMs ?? 0;
  const trackId = name === "call.ogg" ? undefined : (track?.id ?? name);
  const [media, setMedia] = useState<{ url: string; filename: string }>();
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState("1");
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(0);
  const audio = useRef<HTMLAudioElement>(null);
  const resume = useRef(false);
  const transcript = useRef<HTMLOListElement>(null);
  const [query, setQuery] = useState("");
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const turns = useMemo(
    () => [...(call.transcript?.turns ?? [])].sort((a, b) => a.start - b.start),
    [call.transcript],
  );
  const active = activeTurnIndex(turns, position);
  const search = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      turns
        .map((turn, index) => ({ turn, index }))
        .filter(({ turn }) => (turn.speaker + " " + turn.text).toLowerCase().includes(search)),
    [turns, search],
  );

  useEffect(() => {
    if (!name) return;
    const controller = new AbortController();
    const { signal } = controller;
    setMedia(undefined);
    setDuration(0);
    setPlaying(false);
    setFailed(false);
    async function load(filename: CallTrack["name"]) {
      if (client.getAudioBlobUrl) {
        const url = await client.getAudioBlobUrl(call.id, trackId, signal);
        if (!signal.aborted) setMedia({ url, filename });
      } else {
        const blob = await client.getTrack(call.id, filename, signal);
        const url = recordingObjectUrl(blob, signal);
        setMedia({ url, filename: blob.type === "audio/wav" ? filename.replace(".ogg", ".wav") : filename });
      }
    }
    void load(name).catch(() => {
      if (!signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [call.id, name, trackId, client, attempt]);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = window.setTimeout(() => setCopyState("idle"), 3000);
    return () => window.clearTimeout(timer);
  }, [copyState]);

  useEffect(() => {
    const list = transcript.current;
    const row = list?.querySelector('[aria-current="time"]');
    if (!playing || search || !list || !row) return;
    const bounds = list.getBoundingClientRect();
    const item = row.getBoundingClientRect();
    if (item.top < bounds.top || item.bottom > bounds.bottom) {
      list.scrollTop += item.top - bounds.top;
    }
  }, [active, playing, search]);

  async function copyTranscript() {
    try {
      await navigator.clipboard.writeText(
        turns.map((turn) => `[${formatCallTime(turn.start)}] ${turn.speaker}: ${turn.text}`).join("\n"),
      );
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }

  function seek(seconds: number) {
    if (!audio.current) return;
    audio.current.currentTime = trackTime(seconds, offsetMs, audio.current.duration);
    setPosition(recordingTime(audio.current.currentTime, offsetMs));
  }

  function play(element: HTMLAudioElement) {
    void element.play().catch((error) => {
      if (error.name !== "AbortError" && audio.current === element) setFailed(true);
    });
  }

  return (
    <section aria-label="Call recording" className="flex min-w-0 flex-col gap-4">
      {name ? (
        <div className="flex flex-col gap-2 rounded-xl bg-muted p-3">
          <div className="flex flex-wrap items-center gap-2">
            <AudioLines aria-hidden className="size-5 text-primary" />
            <CallSelect
              label="Audio track"
              items={tracks.map((track) => ({ value: track.name, label: trackLabel(track) }))}
              value={name}
              onChange={(next) => {
                if (next === name) return;
                const element = audio.current;
                if (element && element.readyState >= HTMLMediaElement.HAVE_METADATA) {
                  resume.current = !element.paused && !element.ended;
                  setPosition(recordingTime(element.currentTime, offsetMs));
                  element.pause();
                }
                setMedia(undefined);
                setSelected(next);
              }}
            />
            <div className="ml-auto">
              <CallSelect
                label="Playback speed"
                items={speeds}
                value={speed}
                onChange={(value) => {
                  setSpeed(value);
                  if (audio.current) audio.current.playbackRate = Number(value);
                }}
              />
            </div>
            {media && (
              <Button
                nativeButton={false}
                render={<a href={media.url} download={media.filename} />}
                aria-label="Download audio"
                title="Download audio"
                size="icon"
                variant="ghost"
                className="size-11"
              >
                <Download />
              </Button>
            )}
          </div>
          {media && (
            <audio
              key={media.url}
              src={media.url}
              ref={audio}
              preload="metadata"
              onLoadedMetadata={({ currentTarget: element }) => {
                if (Number.isFinite(element.duration)) setDuration(element.duration);
                element.playbackRate = Number(speed);
                element.currentTime = trackTime(position, offsetMs, element.duration);
                setPosition(recordingTime(element.currentTime, offsetMs));
                if (resume.current) play(element);
                resume.current = false;
              }}
              onTimeUpdate={({ currentTarget }) => setPosition(recordingTime(currentTarget.currentTime, offsetMs))}
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
              onError={() => setFailed(true)}
            />
          )}
          {failed ? (
            <div role="alert" className="flex items-center justify-between gap-2">
              Audio unavailable.
              <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                Retry
              </Button>
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <Button
                size="icon"
                className="size-11"
                aria-label={playing ? "Pause" : "Play"}
                disabled={!media}
                onClick={() => {
                  const element = audio.current;
                  if (element) {
                    if (element.paused) play(element);
                    else element.pause();
                  }
                }}
              >
                {playing ? <Pause /> : <Play />}
              </Button>
              <div className="flex min-w-0 flex-1 flex-col">
                <input
                  aria-label="Seek recording"
                  type="range"
                  min={recordingTime(0, offsetMs)}
                  max={recordingTime(duration, offsetMs)}
                  step="0.001"
                  disabled={!duration}
                  value={Math.min(recordingTime(duration, offsetMs), position)}
                  aria-valuetext={formatCallTime(position)}
                  onChange={(e) => seek(e.currentTarget.valueAsNumber)}
                  className="h-7 w-full cursor-pointer accent-primary"
                />
                <div className="flex justify-between text-xs tabular-nums text-muted-foreground">
                  <span>{formatCallTime(position)}</span>
                  <span>{media ? formatCallTime(recordingTime(duration, offsetMs)) : "Loading audio…"}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        <p className="text-muted-foreground">No audio tracks available.</p>
      )}
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">Transcript</h3>
        <Button
          variant="ghost"
          className="min-h-11"
          aria-live="polite"
          disabled={!turns.length}
          onClick={copyTranscript}
        >
          {copyState === "copied" ? <Check /> : <Copy />}
          {copyState === "copied" ? "Copied" : "Copy transcript"}
        </Button>
      </div>
      {copyState === "failed" && (
        <p role="alert">Clipboard unavailable. Allow clipboard access and try again.</p>
      )}
      {turns.length ? (
        <>
          <div className="flex items-center gap-2">
            <Search aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <Input
              type="search"
              aria-label="Search transcript"
              placeholder="Search transcript or speaker"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {!matches.length && <p role="status">No matches. Try another word or speaker.</p>}
          <ol ref={transcript} className="flex max-h-96 flex-col gap-1 overflow-y-auto">
            {matches.map(({ turn, index }) => (
              <li key={index}>
                <button
                  type="button"
                  disabled={!media || failed}
                  aria-current={turn === turns[active] ? "time" : undefined}
                  onClick={() => seek(turn.start)}
                  className={cn(
                    "flex w-full items-start gap-3 rounded-lg p-3 text-left hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                    turn === turns[active] && "bg-accent text-accent-foreground",
                  )}
                >
                  <span className="pt-0.5 text-xs tabular-nums text-muted-foreground">
                    [{formatCallTime(turn.start)}]
                  </span>
                  <span className="flex min-w-0 flex-col gap-1">
                    <Badge
                      className="max-w-full"
                      variant={turn.speaker === turns[0]?.speaker ? "default" : "outline"}
                    >
                      <span className="truncate">{turn.speaker}</span>
                    </Badge>
                    <span className="text-sm wrap-anywhere">{turn.text}</span>
                  </span>
                </button>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p className="text-muted-foreground">{call.transcript?.text || "No transcript available."}</p>
      )}
    </section>
  );
}
