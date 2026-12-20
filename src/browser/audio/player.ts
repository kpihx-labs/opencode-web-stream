import { SPEECH_PRIORITY, VOICE_HANDOFF_MS, type SpeechKind, type Utterance } from "../../shared/protocol.js";
import { log } from "../log.js";
import { postTts, type TtsBoundary, type TtsPayload } from "../net.js";

/**
 * The voice.
 *
 * A priority queue of utterances played through one audio graph. Server
 * synthesis (Kokoro and friends, through the daemon) is preferred; the
 * browser's own `speechSynthesis` is the fallback, chunked because Chromium
 * truncates long utterances.
 *
 * Two behaviours matter for the feel of the thing:
 *
 * - **Preemption.** A blocking event outranks a narration beat, so it plays
 *   at once and the beat is dropped. Items of the same answer keep their
 *   order through a stream id and sequence number.
 * - **Resumable interruption.** A barge-in stops audio instantly and keeps
 *   what was already heard, so the session can either resume mid-answer or
 *   tell the streamer exactly where the user cut in.
 */

export type PlayerEvents = {
  onStart: (utterance: Utterance, resumed?: boolean) => void;
  onEnd: (utterance: Utterance, completed: boolean, heardText: string) => void;
  onIdle: () => void;
  onError: (error: unknown) => void;
};

type QueueItem = {
  utterance: Utterance;
  enqueuedAt: number;
  /** Prefetched audio, when synthesis ran ahead of playback. */
  audio?: Promise<TtsPayload | undefined>;
  /** Set when resuming a paused buffer mid-utterance after a false barge-in. */
  decodedBuffer?: AudioBuffer;
  boundaries?: TtsBoundary[];
  resumeOffsetSec?: number;
  /** True once `onStart` has notified the UI for this item. */
  announced?: boolean;
};

export type PlayerOptions = {
  /** Called to know whether server TTS is available right now. */
  serverAvailable: () => boolean;
  rate?: number;
  lang?: string;
};

export class VoicePlayer {
  private queue: QueueItem[] = [];
  private current?: { item: QueueItem; startedAt: number; stop: (completed: boolean, pause?: boolean) => void; handoff: (maxMs: number) => void };
  private pausedItem?: QueueItem;
  private context?: AudioContext;
  private destination?: MediaStreamAudioDestinationNode;
  private gain?: GainNode;
  private directConnected = false;
  private loopbackActive = false;
  private playing = false;
  private paused = false;
  private rate: number;
  private lang: string;
  /** Utterance streams that were cancelled; late chunks of them are dropped. */
  private readonly deadStreams = new Set<string>();
  private lastCompleted?: { utterance: Utterance; text: string };

  constructor(
    private readonly opts: PlayerOptions,
    private readonly events: PlayerEvents,
  ) {
    this.rate = opts.rate ?? 1;
    this.lang = opts.lang ?? "fr-FR";
  }

  /**
   * The audio graph. Output is routed through a MediaStream so the microphone
   * capture can reference it for echo cancellation, which browsers only apply
   * to audio they consider remote.
   */
  async unlock(): Promise<MediaStream | undefined> {
    if (!this.context) {
      const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return undefined;
      this.context = new Ctor();
      this.gain = this.context.createGain();
      this.destination = this.context.createMediaStreamDestination();
      this.gain.connect(this.destination);
      if (!this.loopbackActive) {
        this.gain.connect(this.context.destination);
        this.directConnected = true;
      }
    }
    if (this.context.state === "suspended") await this.context.resume().catch(() => undefined);
    // Play a 1-sample silent buffer inside the user gesture to unlock WebAudio on Android/iOS.
    try {
      const silent = this.context.createBuffer(1, 1, this.context.sampleRate || 22050);
      const src = this.context.createBufferSource();
      src.buffer = silent;
      src.connect(this.context.destination);
      src.start(0);
    } catch {
      // not fatal
    }
    // A near-silent utterance satisfies the browser's gesture requirement.
    if ("speechSynthesis" in window) {
      try {
        const warmup = new SpeechSynthesisUtterance(" ");
        warmup.volume = 0;
        speechSynthesis.speak(warmup);
      } catch {
        // not fatal
      }
    }
    return this.destination?.stream;
  }

  /**
   * When the WebRTC loopback plays `destination.stream` via `<audio>`,
   * disconnect direct `context.destination` so audio never plays twice (echo).
   */
  setLoopbackActive(active: boolean) {
    this.loopbackActive = active;
    if (!this.gain || !this.context) return;
    if (active && this.directConnected) {
      try {
        this.gain.disconnect(this.context.destination);
      } catch {
        // already disconnected
      }
      this.directConnected = false;
    } else if (!active && !this.directConnected) {
      try {
        this.gain.connect(this.context.destination);
        this.directConnected = true;
      } catch {
        // ignore
      }
    }
  }

  setRate(rate: number) {
    this.rate = Math.max(0.6, Math.min(2, rate));
  }

  setLang(lang: string) {
    this.lang = lang;
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get pending(): number {
    return this.queue.length + (this.current ? 1 : 0);
  }

  enqueue(utterance: Utterance) {
    if (utterance.streamId && this.deadStreams.has(utterance.streamId)) return;
    const playing = this.current;
    // Only a genuinely new voice turn takes over the speaker. Signals
    // (permissions, beats, system notices) never cut it — they just queue.
    const freshVoice =
      utterance.kind === "reply" &&
      (!utterance.streamId || utterance.streamId !== playing?.item.utterance.streamId);
    const item: QueueItem = { utterance, enqueuedAt: Date.now() };
    this.queue.push(item);
    this.sortQueue();
    this.prefetch();
    if (playing && freshVoice) {
      // Hand off: accelerate the old utterance so it finishes inside a fixed
      // window before the new voice starts. Never an abrupt cut.
      log.debug("voice handoff", { from: playing.item.utterance.kind, maxMs: VOICE_HANDOFF_MS });
      playing.handoff(VOICE_HANDOFF_MS);
    }
    void this.pump();
  }

  /**
   * Order by priority, then by position inside an answer stream, then by
   * arrival. Answer chunks must never overtake each other.
   */
  private sortQueue() {
    this.queue.sort((a, b) => {
      const byPriority = SPEECH_PRIORITY[b.utterance.kind] - SPEECH_PRIORITY[a.utterance.kind];
      if (byPriority !== 0) return byPriority;
      if (a.utterance.streamId && a.utterance.streamId === b.utterance.streamId) {
        return (a.utterance.streamSeq ?? 0) - (b.utterance.streamSeq ?? 0);
      }
      return a.enqueuedAt - b.enqueuedAt;
    });
  }

  /** Synthesize the next few items while the current one plays. */
  private prefetch() {
    if (!this.opts.serverAvailable()) return;
    for (const item of this.queue.slice(0, 4)) {
      if (item.audio) continue;
      item.audio = postTts(item.utterance.text, item.utterance.lang)
        .catch((err) => {
          log.warn("tts prefetch failed", err instanceof Error ? err.message : String(err));
          return undefined;
        });
    }
  }

  private async pump() {
    if (this.playing || this.paused) return;
    const item = this.nextPlayable();
    if (!item) {
      this.events.onIdle();
      return;
    }
    this.playing = true;
    try {
      await this.play(item);
    } catch (err) {
      log.warn("playback failed", err);
      this.events.onError(err);
    } finally {
      this.playing = false;
      this.prefetch();
      void this.pump();
    }
  }

  /** Drop expired items; return the first one still worth saying. */
  private nextPlayable(): QueueItem | undefined {
    const now = Date.now();
    while (this.queue.length) {
      const item = this.queue[0];
      const { expiresAt, streamId, kind } = item.utterance;
      const expired = expiresAt > 0 && now > expiresAt;
      const dead = streamId ? this.deadStreams.has(streamId) : false;
      if (!expired && !dead) return this.queue.shift();
      this.queue.shift();
      log.debug("dropping utterance", { kind, reason: expired ? "expired" : "cancelled" });
    }
    return undefined;
  }

  private async play(item: QueueItem): Promise<void> {
    if (item.decodedBuffer && this.context) {
      await this.playBuffer(item, item.decodedBuffer, item.boundaries);
      return;
    }
    const payload = this.opts.serverAvailable()
      ? await (item.audio ?? postTts(item.utterance.text, item.utterance.lang).catch(() => undefined))
      : undefined;
    if (this.paused) {
      this.pausedItem = item;
      return;
    }
    if (payload?.blob && this.context) {
      let buffer: AudioBuffer;
      try {
        buffer = await this.context.decodeAudioData(await payload.blob.arrayBuffer());
      } catch (err) {
        log.warn("decode failed, falling back to browser voice", err);
        await this.playSpeechSynthesis(item);
        return;
      }
      if (this.paused) {
        this.pausedItem = { ...item, decodedBuffer: buffer, boundaries: payload.boundaries };
        return;
      }
      await this.playBuffer(item, buffer, payload.boundaries);
      return;
    }
    await this.playSpeechSynthesis(item);
  }

  private async playBuffer(item: QueueItem, buffer: AudioBuffer, boundaries?: TtsBoundary[]): Promise<void> {
    const context = this.context!;
    if (context.state === "suspended") await context.resume().catch(() => undefined);
    if (this.gain) this.gain.gain.setValueAtTime(1, context.currentTime);
    const baseOffsetSec = Math.max(0, Math.min(item.resumeOffsetSec ?? 0, Math.max(0, buffer.duration - 0.1)));
    await new Promise<void>((resolve) => {
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.playbackRate.value = this.rate;
      source.connect(this.gain!);
      const startedAt = context.currentTime;
      let settled = false;
      let handoffTimer: number | undefined;
      const finish = (completed: boolean, pause = false) => {
        if (settled) return;
        settled = true;
        if (handoffTimer !== undefined) {
          window.clearTimeout(handoffTimer);
          handoffTimer = undefined;
        }
        try {
          source.onended = null;
          source.stop();
          source.disconnect();
        } catch {
          // already stopped
        }
        const playedSec = Math.max(0, context.currentTime - startedAt) * this.rate;
        const totalOffsetSec = baseOffsetSec + playedSec;
        if (pause && !completed) {
          // Keep exact decoded buffer + position (minus 150ms overlap) unless the item already virtually finished.
          if (buffer.duration - totalOffsetSec > 0.18) {
            this.pausedItem = {
              ...item,
              decodedBuffer: buffer,
              boundaries,
              resumeOffsetSec: Math.max(0, totalOffsetSec - 0.15),
              announced: true,
            };
          } else {
            this.pausedItem = undefined;
          }
        }
        const fraction = buffer.duration > 0 ? Math.min(1, totalOffsetSec / buffer.duration) : 1;
        const exactHeard = !completed && boundaries?.length ? heardFromBoundaries(boundaries, totalOffsetSec * 1000) : undefined;
        this.current = undefined;
        this.finishItem(item, completed, fraction, exactHeard);
        resolve();
      };
      source.onended = () => finish(true);
      this.current = {
        item,
        startedAt: Date.now(),
        stop: (completed, pause = false) => {
          // Instant playout drain: silence gain before stopping source so cut-off is <5ms.
          try {
            if (!completed && this.gain) this.gain.gain.setValueAtTime(0, context.currentTime);
            source.stop();
            source.disconnect();
          } catch {
            // already stopped
          }
          finish(completed, pause);
        },
        handoff: (maxMs) => {
          if (settled) return;
          // Speed the tail up so it finishes inside the window, then a hard
          // deadline guarantees the new voice starts on time — no silent gap.
          const remaining = Math.max(0, buffer.duration - baseOffsetSec - (context.currentTime - startedAt) * source.playbackRate.value);
          const accelerated = Math.min(4, Math.max(source.playbackRate.value, remaining / Math.max(0.05, maxMs / 1000)));
          try {
            source.playbackRate.setValueAtTime(accelerated, context.currentTime);
          } catch {
            // playbackRate already at its ceiling
          }
          handoffTimer = window.setTimeout(() => {
            handoffTimer = undefined;
            finish(true);
          }, maxMs + 20);
        },
      };
      try {
        const wasAnnounced = Boolean(item.announced);
        item.announced = true;
        this.events.onStart(item.utterance, wasAnnounced);
        source.start(0, baseOffsetSec);
      } catch (err) {
        log.warn("audio start failed", err);
        finish(false);
      }
    });
  }

  /**
   * Browser fallback. Chromium cuts utterances at roughly fifteen seconds, so
   * the text is chunked and chained; a watchdog covers the case where `onend`
   * never fires, which happens when an utterance is garbage collected.
   */
  private async playSpeechSynthesis(item: QueueItem): Promise<void> {
    if (!("speechSynthesis" in window)) {
      this.finishItem(item, true, 1);
      return;
    }
    const chunks = chunkForSynthesis(item.utterance.text);
    let spokenChunks = 0;
    let cancelled = false;
    await new Promise<void>((resolve) => {
      let settled = false;
      let handoffTimer: number | undefined;
      const finish = (completed: boolean) => {
        if (settled) return;
        settled = true;
        if (handoffTimer !== undefined) {
          window.clearTimeout(handoffTimer);
          handoffTimer = undefined;
        }
        this.current = undefined;
        const fraction = chunks.length ? spokenChunks / chunks.length : 1;
        this.finishItem(item, completed, fraction);
        resolve();
      };
      this.current = {
        item,
        startedAt: Date.now(),
        stop: (completed) => {
          cancelled = true;
          try {
            speechSynthesis.cancel();
          } catch {
            // ignore
          }
          finish(completed);
        },
        handoff: (maxMs) => {
          if (settled) return;
          // The browser voice cannot change speed mid-utterance; bound its tail
          // and cancel it so the next voice never overlaps.
          handoffTimer = window.setTimeout(() => {
            handoffTimer = undefined;
            cancelled = true;
            try {
              speechSynthesis.cancel();
            } catch {
              // ignore
            }
            finish(true);
          }, maxMs + 20);
        },
      };
      const speakNext = (index: number) => {
        if (cancelled) return;
        if (index >= chunks.length) {
          finish(true);
          return;
        }
        const utterance = new SpeechSynthesisUtterance(chunks[index]);
        const lang = localeFor(item.utterance.lang) ?? this.lang;
        utterance.lang = lang;
        utterance.rate = this.rate;
        const voice = pickVoice(lang);
        if (voice) utterance.voice = voice;
        let advanced = false;
        const advance = () => {
          if (advanced) return;
          advanced = true;
          window.clearTimeout(watchdog);
          spokenChunks = index + 1;
          speakNext(index + 1);
        };
        utterance.onend = advance;
        utterance.onerror = advance;
        // Roughly 12 characters per second, plus headroom.
        const watchdog = window.setTimeout(advance, 4000 + chunks[index].length * 90);
        try {
          speechSynthesis.speak(utterance);
        } catch (err) {
          log.warn("speechSynthesis.speak failed", err);
          advance();
        }
      };
      const wasAnnounced = Boolean(item.announced);
      item.announced = true;
      this.events.onStart(item.utterance, wasAnnounced);
      speakNext(0);
    });
  }

  private finishItem(item: QueueItem, completed: boolean, fraction: number, exactHeard?: string) {
    const heardText = completed ? item.utterance.text : exactHeard ?? approximateHeard(item.utterance.text, fraction);
    if (completed) this.lastCompleted = { utterance: item.utterance, text: item.utterance.text };
    this.events.onEnd(item.utterance, completed, heardText);
  }

  /**
   * Stop immediately, keeping the queue. Returns what the user actually heard,
   * which the daemon passes to the streamer so it knows where it was cut.
   */
  interrupt(): string {
    const playing = this.current;
    if (!playing) {
      this.paused = true;
      return this.lastCompleted?.text ?? "";
    }
    const utterance = playing.item.utterance;
    this.paused = true;
    playing.stop(false, true);
    return utterance.text;
  }

  /** Continue after a barge-in that led nowhere. */
  resume() {
    this.paused = false;
    if (this.pausedItem) {
      const item = this.pausedItem;
      this.pausedItem = undefined;
      if (!item.utterance.streamId || !this.deadStreams.has(item.utterance.streamId)) {
        this.queue.unshift(item);
      }
    }
    void this.pump();
  }

  /** Drop pending speech. With no argument, everything. */
  cancel(opts: { utteranceId?: string; streamId?: string; kind?: SpeechKind } = {}) {
    if (opts.streamId) {
      this.deadStreams.add(opts.streamId);
      if (this.deadStreams.size > 50) this.deadStreams.delete(this.deadStreams.values().next().value as string);
      if (this.pausedItem?.utterance.streamId === opts.streamId) this.pausedItem = undefined;
      this.queue = this.queue.filter((item) => item.utterance.streamId !== opts.streamId);
      if (this.current?.item.utterance.streamId === opts.streamId) this.current.stop(false);
    } else if (opts.utteranceId) {
      if (this.pausedItem?.utterance.id === opts.utteranceId) this.pausedItem = undefined;
      this.queue = this.queue.filter((item) => item.utterance.id !== opts.utteranceId);
      if (this.current?.item.utterance.id === opts.utteranceId) this.current.stop(false);
    } else if (opts.kind) {
      if (this.pausedItem?.utterance.kind === opts.kind) this.pausedItem = undefined;
      this.queue = this.queue.filter((item) => item.utterance.kind !== opts.kind);
      if (this.current?.item.utterance.kind === opts.kind) this.current.stop(false);
    } else {
      this.pausedItem = undefined;
      this.queue = [];
      this.current?.stop(false);
    }
    this.paused = false;
  }

  /** Say the last completed utterance again. */
  repeat(): boolean {
    const last = this.lastCompleted;
    if (!last) return false;
    this.enqueue({ ...last.utterance, id: `${last.utterance.id}_repeat`, streamId: undefined, streamSeq: undefined, expiresAt: 0 });
    return true;
  }

  destroy() {
    this.cancel();
    try {
      speechSynthesis.cancel();
    } catch {
      // ignore
    }
    void this.context?.close().catch(() => undefined);
    this.context = undefined;
  }
}

/** Chromium truncates long utterances; keep each piece comfortably short. */
export function chunkForSynthesis(text: string, limit = 180): string[] {
  if (text.length <= limit) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(" : "), window.lastIndexOf(" "));
    const at = cut > 40 ? cut + 1 : limit;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/** Exact words heard according to TTS WordBoundary timings up to `elapsedMs`. */
export function heardFromBoundaries(boundaries: TtsBoundary[], elapsedMs: number): string {
  if (elapsedMs <= 0) return "";
  const spoken: string[] = [];
  for (const b of boundaries) {
    if (b.offsetMs <= elapsedMs) spoken.push(b.text);
    else break;
  }
  return spoken.join(" ").trim();
}

/** What the listener heard before the cut, to the nearest word. */
export function approximateHeard(text: string, fraction: number): string {
  if (fraction >= 1) return text;
  if (fraction <= 0) return "";
  const cut = Math.floor(text.length * fraction);
  const space = text.lastIndexOf(" ", cut);
  return text.slice(0, space > 0 ? space : cut).trim();
}

/**
 * "fr" -> "fr-FR", "en" -> "en-US": ICU's likely-subtags data picks the
 * region, so no table is kept here.
 */
export function localeFor(lang: string | undefined): string | undefined {
  if (!lang) return undefined;
  try {
    const maximized = new Intl.Locale(lang).maximize();
    return maximized.region ? `${maximized.language}-${maximized.region}` : maximized.language;
  } catch {
    return undefined;
  }
}

let voiceCache: SpeechSynthesisVoice[] = [];

export function primeVoices() {
  if (!("speechSynthesis" in window)) return;
  const update = () => {
    const list = speechSynthesis.getVoices();
    if (list.length) voiceCache = list;
  };
  update();
  speechSynthesis.addEventListener?.("voiceschanged", update);
}

function pickVoice(lang: string): SpeechSynthesisVoice | undefined {
  if (!voiceCache.length && "speechSynthesis" in window) voiceCache = speechSynthesis.getVoices();
  const prefix = lang.slice(0, 2).toLowerCase();
  return (
    voiceCache.find((v) => v.lang === lang && v.localService) ??
    voiceCache.find((v) => v.lang === lang) ??
    voiceCache.find((v) => v.lang.toLowerCase().startsWith(prefix))
  );
}
