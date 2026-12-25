import type { ServerMessage } from "../shared/protocol.js";
import { Microphone } from "./audio/mic.js";
import { VoicePlayer, primeVoices } from "./audio/player.js";
import { BrowserRecognizer } from "./audio/recognizer.js";
import { log } from "./log.js";
import { DaemonLink, postAudio } from "./net.js";
import { Cockpit } from "./ui.js";

declare const __VERSION__: string;

/**
 * The cockpit: the duplex loop that runs inside OpenCode Web.
 *
 * It owns the microphone, the voice, and the link to the daemon, and it makes
 * exactly one class of decision — the one that must happen in under a tenth of
 * a second, locally: when the user starts talking over the agent, cut the
 * audio now. Everything else (is this noise, what did they mean, should the
 * agent be interrupted) travels to the streamer, because those are judgements.
 *
 * Transcription takes whichever path is available: the daemon's endpoint when
 * it has one, the browser's recognizer otherwise, each feeding the same
 * pipeline.
 */

const STATE_KEY = "__opencodeWebStream";
const LANG_KEY = "opencodeWebStream.lang";
/**
 * The opencode-web-voice plugin, when installed alongside, has its own
 * language selector. Honouring it means one switch for both plugins.
 */
const VOICE_PLUGIN_LANG_KEY = "opencodeWebVoiceLang";
const V2_VOICE_LANG_KEY = "kpihx-voice-lang";
const VOICE_PLUGIN_SELECT = "select.opencode-web-voice-plugin-lang-select";
const LIVE_KEY = "opencodeWebStream.live";
const MUTE_KEY = "opencodeWebStream.muted";
const MIC_KEY = "opencodeWebStream.mic";
const RATE_KEY = "opencodeWebStream.rate";
const RATE_STEPS = [1, 1.25, 1.5, 1.75, 2, 0.85];
const NO_DELEGATE_KEY = "opencodeWebStream.noDelegate";
/** Canonical agent catalog from the daemon's /api/agent status, never guessed from case. */
let canonicalAgents: Array<{ id: string; name?: string }> = [];

/** Resolve a display label to a canonical agent id, case-insensitively. */
function canonicalAgentId(label: string, agents: Array<{ id: string; name?: string }>): string {
  return agents.find((a) => a.id.toLowerCase() === label.toLowerCase() || a.name?.toLowerCase() === label.toLowerCase())?.id ?? label;
}

/** Canonicalize the agent keys Rune Web persists in its model-selection store. */
function normalizeModelSelection(agents: Array<{ id: string; name?: string }>): void {
  const key = "opencode.global.dat:rune.model-selection";
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return;
    const store = JSON.parse(raw) as Record<string, { agent?: string; choices?: Record<string, unknown> }>;
    let changed = false;
    for (const entry of Object.values(store)) {
      if (typeof entry.agent === "string") {
        const canonical = canonicalAgentId(entry.agent, agents);
        if (canonical !== entry.agent) { entry.agent = canonical; changed = true; }
      }
      if (entry.choices) {
        for (const k of Object.keys(entry.choices)) {
          const canonical = canonicalAgentId(k, agents);
          if (canonical !== k) {
            entry.choices[canonical] = entry.choices[k];
            delete entry.choices[k];
            changed = true;
          }
        }
      }
    }
    if (changed) localStorage.setItem(key, JSON.stringify(store));
  } catch {
    // ignore storage parse failures
  }
}

/** A barge-in with no words behind it: resume rather than sit in silence. */
const FALSE_BARGE_IN_MS = 2200;

type Global = typeof globalThis & {
  [STATE_KEY]?: {
    destroy: () => void;
    logs: () => unknown[];
    version: string;
    directory: () => string;
    /** Read-only cockpit state, for honest browser-side verification. */
    state: () => Record<string, unknown>;
  };
};

type SttMode = "auto" | "hex" | "browser" | "url";
const STT_MODES: SttMode[] = ["hex", "browser", "url", "auto"];

/** Pure echo filter: drop browser-STT finals that are the agent's own speech. */
export function isAgentEcho(
  text: string,
  recentSpoken: Array<{ text: string; at: number }>,
  speaking: boolean,
  lastSpokeAt: number,
  now = Date.now(),
): boolean {
  const normalize = (s: string) => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  const heard = normalize(text);
  if (!heard) return false;
  for (const spoken of recentSpoken) {
    if (now - spoken.at > 12000) continue;
    const said = normalize(spoken.text);
    if (!said) continue;
    if (heard === said || said.includes(heard) || heard.includes(said)) return true;
  }
  if (speaking || now - lastSpokeAt < 2500) {
    const words = heard.split(" ").filter((w) => w.length > 2);
    for (const spoken of recentSpoken) {
      if (now - spoken.at > 12000) continue;
      const said = new Set(normalize(spoken.text).split(" ").filter((w) => w.length > 2));
      if (words.length && words.filter((w) => said.has(w)).length / words.length >= 0.6) return true;
    }
  }
  return false;
}

class CockpitApp {
  private readonly link: DaemonLink;
  private readonly player: VoicePlayer;
  private readonly ui: Cockpit;
  private mic?: Microphone;
  private recognizer?: BrowserRecognizer;
  private sessionID = "";
  /** The workspace in the URL. Known even on the new-session page, which is what lets the daemon create a session there. */
  private directory = "";
  private live = false;
  private muted = readFlag(MUTE_KEY, false);
  private micEnabled = readFlag(MIC_KEY, true);
  private rate = readRate();
  private digest = true;
  private noDelegate = readFlag(NO_DELEGATE_KEY, false);
  private serverEars = false;
  private serverVoice = false;
  private sttEngine: "browser" | "server" | "hex" = "hex";
  private sttMode: SttMode = "hex";
  private sttAvailable = true;
  private unlocked = false;
  private speakingUtterance?: string;
  private recentSpoken: Array<{ text: string; at: number }> = [];
  private lastSpokeAt = 0;
  private interruptedAt = 0;
  private interruptedHeard = "";
  private falseBargeTimer?: number;
  private pendingTranscripts = new Set<AbortController>();
  /** "fr-FR", "en-US", … or "auto". */
  private lang = resolveLanguagePreference();
  /** Two-letter codes the daemon is configured for; the chip cycles through these plus "auto". */
  private languages: string[] = ["fr", "en"];
  private voicePluginSelect?: HTMLSelectElement;
  private lastMetaKey = "";
  private metaSyncTimer?: number;
  private sessionCandidate = "";
  private sessionSwitchTimer?: number;
  private listenEpoch = 0;
  private destroyed = false;

  constructor() {
    this.ui = new Cockpit({
      onToggleLive: () => void this.toggleLive(),
      onToggleMute: () => this.toggleMute(),
      onCancelInject: (injectId) => this.link.send({ type: "cancel_inject", sessionID: this.sessionID, injectId }),
      onStop: () => {
        this.player.cancel();
        this.link.send({ type: "control", sessionID: this.sessionID, action: "stop" });
      },
      onToggleMic: () => this.toggleMic(),
      onToggleDigest: () => {
        this.digest = !this.digest;
        this.link.send({ type: "prefs", sessionID: this.sessionID, digest: this.digest });
        this.ui.update({ digest: this.digest });
      },
      onToggleNoDelegate: () => {
        this.noDelegate = !this.noDelegate;
        // Only the new-session page writes the global default; established
        // sessions keep a per-session preference owned by the daemon.
        if (!this.sessionID) writeFlag(NO_DELEGATE_KEY, this.noDelegate);
        this.link.send({ type: "prefs", sessionID: this.sessionID, noDelegate: this.noDelegate });
        this.ui.update({ noDelegate: this.noDelegate, noDelegatePending: false });
      },
      onCycleLang: () => this.cycleLanguage(),
      onToggleSttMode: () => this.toggleSttMode(),
      onCycleRate: () => this.cycleRate(),
    });

    this.player = new VoicePlayer(
      { serverAvailable: () => this.serverVoice, lang: this.recognizerLang(), rate: this.rate },
      {
        onStart: (utterance, resumed) => {
          this.speakingUtterance = utterance.id;
          this.lastSpokeAt = Date.now();
          if (!resumed) {
            this.recentSpoken.push({ text: utterance.text, at: this.lastSpokeAt });
            while (this.recentSpoken.length > 10) this.recentSpoken.shift();
            this.ui.showSaying(utterance.text, utterance.id);
          }
          this.mic?.setDucked(true);
          this.ui.update({ state: "speaking" });
        },
        onEnd: (utterance, completed, heardText) => {
          this.speakingUtterance = undefined;
          this.lastSpokeAt = Date.now();
          this.link.send({ type: "spoken", sessionID: this.sessionID, utteranceId: utterance.id, completed, heardText: completed ? undefined : heardText });
        },
        onIdle: () => {
          this.lastSpokeAt = Date.now();
          this.mic?.setDucked(false);
          this.ui.showSaying(undefined);
        },
        onError: (err) => log.warn("player error", err),
      },
    );

    this.link = new DaemonLink({
      onMessage: (msg) => this.onServerMessage(msg),
      onOpen: () => {
        const meta = this.currentUiMeta();
        this.ui.update({ connected: true });
        this.link.attach(this.sessionID, this.directory, !document.hidden, meta);
        if (this.live) {
          this.link.send({ type: "live", sessionID: this.sessionID, enabled: true, directory: this.directory || undefined, lang: this.transcriptLang(), ...meta });
        }
      },
      onClose: () => this.ui.update({ connected: false }),
    });
  }

  async start() {
    primeVoices();
    this.sessionID = sessionIdFromLocation();
    this.directory = resolveWorkspaceDirectory(this.sessionID);
    this.sessionCandidate = this.sessionID;
    this.ui.mount();
    this.updateSessionBadge();
    this.ui.update({ muted: this.muted, micEnabled: this.micEnabled, digest: this.digest, noDelegate: this.noDelegate, noDelegatePending: true, state: "idle", lang: this.lang, rate: this.rate, sttMode: this.sttMode, sttAvailable: this.sttAvailable });
    this.refreshDirState();
    this.link.open();
    void this.refreshStatus();
    this.watchVoicePluginSelector();
    this.watchComposerMeta();
    window.addEventListener("storage", (event) => {
      if (event.key === VOICE_PLUGIN_LANG_KEY || event.key === V2_VOICE_LANG_KEY || event.key === LANG_KEY) {
        this.setLanguage(resolveLanguagePreference(), false);
      }
      // The user picked another project or changed agent/model in the UI: sync immediately.
      if (event.key === TABS_KEY || event.key === TABS_INFO_KEY) this.syncSession();
      if (event.key?.includes("model-selection")) this.syncMeta();
    });
    window.addEventListener("kpihx-voice-lang-change", (event) => {
      const lang = (event as CustomEvent<string>).detail;
      if (lang) this.setLanguage(lang, false);
    });

    // Audio needs a gesture; take the first one the page gets.
    const unlock = () => void this.unlockAudio();
    window.addEventListener("pointerdown", unlock, { once: true, capture: true });
    window.addEventListener("keydown", unlock, { once: true, capture: true });

    window.addEventListener("visibilitychange", () => {
      this.link.send({ type: "visible", sessionID: this.sessionID, visible: !document.hidden });
    });

    // The app is a SPA: follow the session in the URL without a reload.
    window.addEventListener("popstate", () => this.syncSession());
    const historyPush = history.pushState.bind(history);
    history.pushState = (...args: Parameters<typeof history.pushState>) => {
      historyPush(...args);
      queueMicrotask(() => this.syncSession());
    };
    const historyReplace = history.replaceState.bind(history);
    history.replaceState = (...args: Parameters<typeof history.replaceState>) => {
      historyReplace(...args);
      queueMicrotask(() => this.syncSession());
    };
    window.setInterval(() => this.syncSession(), 350);

    if (readFlag(LIVE_KEY, false)) {
      log.info("restoring live mode");
      await this.toggleLive(true);
    }
  }

  private currentUiMeta(): { agent?: string; model?: { providerID: string; modelID: string }; modelLabel?: string } {
    return resolveUiMeta(this.sessionID, this.directory);
  }

  /** Show which session the cockpit is actually following, so a mismatch is visible. */
  private updateSessionBadge() {
    // Live armed on the new-session page: the daemon is waiting for a session.
    const label = this.sessionID ? this.sessionID.replace(/^ses_/, "").slice(0, 8) : this.live ? "armed…" : "";
    this.ui.update({ sessionLabel: label });
  }

  private scheduleMetaSync(delayMs = 75) {
    if (this.metaSyncTimer) window.clearTimeout(this.metaSyncTimer);
    this.metaSyncTimer = window.setTimeout(() => {
      this.metaSyncTimer = undefined;
      this.syncMeta();
    }, delayMs);
  }

  private watchComposerMeta() {
    const onUiActivity = () => this.scheduleMetaSync(75);
    document.addEventListener("click", onUiActivity, { capture: true });
    document.addEventListener("keyup", onUiActivity, { capture: true });
    const observer = new MutationObserver((records) => {
      for (const rec of records) {
        const target = rec.target as Node | null;
        const el = target instanceof Element ? target : target?.parentElement;
        if (!el || el.closest("[data-opencode-stream]")) continue;
        if (el.closest('form, [data-slot="composer-actions"], button[aria-label="Choose agent"], button[data-action="composer-model"]')) {
          this.scheduleMetaSync(75);
          break;
        }
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  private syncMeta(force = false) {
    const meta = this.currentUiMeta();
    const key = `${this.sessionID}|${meta.agent ?? ""}|${meta.model?.providerID ?? ""}/${meta.model?.modelID ?? ""}|${meta.modelLabel ?? ""}`;
    if (!force && key === this.lastMetaKey) return;
    this.lastMetaKey = key;
    if (!meta.agent && !meta.model && !meta.modelLabel) return;
    if (this.sessionID) {
      this.link.send({ type: "prefs", sessionID: this.sessionID, ...meta });
    } else {
      this.link.attach(this.sessionID, this.directory, !document.hidden, meta);
    }
  }

  private syncSession() {
    const next = sessionIdFromLocation();
    const nextDirectory = resolveWorkspaceDirectory(next);
    if (nextDirectory && nextDirectory !== this.directory) {
      this.directory = nextDirectory;
      const meta = this.currentUiMeta();
      this.link.attach(this.sessionID, this.directory, !document.hidden, meta);
      this.refreshDirState();
      // The draft panel is rendered AFTER the plugin starts. Live may have been
      // refused for lack of a directory; re-arm it now that we can read it.
      if (this.live) {
        log.info("re-arming live now that the workspace is known", { directory: this.directory });
        this.link.send({ type: "live", sessionID: this.sessionID, enabled: true, directory: this.directory, lang: this.transcriptLang(), ...meta });
      }
    }
    if (next === this.sessionID) {
      this.syncMeta();
      return;
    }
    // Silence any audio from the session we are leaving IMMEDIATELY so it never
    // keeps talking while the URL switch debounces.
    if (this.live && this.sessionID && next !== this.sessionID) {
      this.player.cancel();
    }
    // Debounce transient URL rewrites during navigation; commit quickly (150ms)
    // so leaving a live session puts it to standby right away.
    if (next !== this.sessionCandidate) {
      this.sessionCandidate = next;
      if (this.sessionSwitchTimer) window.clearTimeout(this.sessionSwitchTimer);
      this.sessionSwitchTimer = window.setTimeout(() => {
        this.sessionSwitchTimer = undefined;
        const stable = sessionIdFromLocation();
        if (stable === this.sessionCandidate && stable !== this.sessionID) this.applySessionSwitch(stable);
      }, 150);
      return;
    }
    // The candidate was seen twice: commit immediately.
    if (this.sessionSwitchTimer) window.clearTimeout(this.sessionSwitchTimer);
    this.sessionSwitchTimer = undefined;
    this.applySessionSwitch(next);
  }

  private applySessionSwitch(next: string) {
    const nextDirectory = resolveWorkspaceDirectory(next);
    // Arriving on a session we just created: keep listening, do not tear down.
    if (next && this.sessionID === "") {
      log.info("new session materialised", { sessionID: next, directory: this.directory });
      this.sessionID = next;
      this.link.attach(next, this.directory, !document.hidden, this.currentUiMeta());
      this.updateSessionBadge();
      return;
    }
    log.info("session changed", { from: this.sessionID || "(new)", to: next || "(new-session)", directory: nextDirectory });
    // A session change is a navigation, not a live command. Never re-arm live
    // automatically: the user alone decides where the speaker is listening.
    if (this.live) {
      this.live = false;
      writeFlag(LIVE_KEY, false);
      this.listenEpoch++;
      void this.stopListening();
      this.player.cancel();
      this.ui.update({ live: false, state: "idle" });
      this.link.send({ type: "live", sessionID: this.sessionID, enabled: false, directory: this.directory });
    }
    if (this.sessionID) this.link.send({ type: "detach", sessionID: this.sessionID });
    this.sessionID = next;
    if (nextDirectory) this.directory = nextDirectory;
    this.lastMetaKey = "";
    this.recentSpoken = [];
    // Clear the view temporarily until the daemon sends the authoritative
    // persisted `history` for `next` (which arrives right after `attach`).
    this.ui.loadHistory([]);
    // Never guess from the global default on a session switch: mark the chip
    // pending until the daemon's authoritative state/status arrives.
    this.ui.update({ noDelegatePending: true });
    this.refreshDirState();
    this.link.attach(next, this.directory, !document.hidden, this.currentUiMeta());
    this.updateSessionBadge();
  }

  /** Grey the live button while no working directory is known. */
  private refreshDirState() {
    this.ui.update({ noDir: !this.directory && !this.sessionID });
  }

  private async refreshStatus() {
    try {
      const res = await fetch(DaemonLink.apiUrl("/api/status"));
      if (!res.ok) return;
      const status = (await res.json()) as {
        tts: { ready: boolean };
        stt: { engine?: "browser" | "server" | "hex"; ready: boolean };
        speech?: { languages: string[] };
      };
      this.serverVoice = status.tts.ready;
      this.applySttStatus(status.stt);
      if (status.speech?.languages?.length) this.languages = status.speech.languages;
      this.ui.update({ serverVoice: this.serverVoice, serverEars: this.serverEars, sttEngine: this.sttEngine });
    } catch {
      // The websocket carries status too; this is only a faster first read.
    }
  }

  private applySttStatus(stt: { engine?: "browser" | "server" | "hex"; ready: boolean; mode?: SttMode; available?: boolean }) {
    const prevEars = this.serverEars;
    this.serverEars = stt.ready;
    this.sttEngine = stt.engine ?? (stt.ready ? "hex" : "browser");
    this.sttMode = stt.mode ?? this.sttMode;
    this.sttAvailable = stt.available ?? stt.ready;
    this.ui.update({ serverEars: this.serverEars, sttEngine: this.sttEngine, sttMode: this.sttMode, sttAvailable: this.sttAvailable });
    if (!this.live || prevEars === this.serverEars) return;
    log.info(this.serverEars ? "switched to local server STT" : "switched to browser STT", { engine: this.sttEngine, mode: this.sttMode });
    if (!this.serverEars) {
      // Release getUserMedia AudioWorklet so Web Speech API has exclusive mic access on Android/Linux.
      const prevMic = this.mic;
      this.mic = undefined;
      void (prevMic?.stop().catch(() => undefined) ?? Promise.resolve()).then(() => {
        if (!this.live || this.serverEars) return;
        this.recognizer?.stop();
        this.recognizer = undefined;
        if (BrowserRecognizer.supported) this.startBrowserRecognitionSync();
      });
    } else if (!this.mic) {
      void this.startServerMic(this.listenEpoch);
    }
  }

  private cycleRate() {
    const idx = RATE_STEPS.findIndex((r) => Math.abs(r - this.rate) < 0.01);
    this.rate = RATE_STEPS[(idx + 1) % RATE_STEPS.length] ?? 1;
    writeString(RATE_KEY, String(this.rate));
    this.player.setRate(this.rate);
    this.ui.update({ rate: this.rate });
    log.info("speech rate changed", { rate: this.rate });
  }

  private toggleSttMode() {
    const index = STT_MODES.indexOf(this.sttMode);
    const next = STT_MODES[(index + 1) % STT_MODES.length] ?? "hex";
    log.info("toggling STT mode", { from: this.sttMode, to: next });
    this.sttMode = next;
    this.ui.update({ sttMode: next });
    this.link.send({ type: "stt_mode", mode: next });
  }

  private toggleMic() {
    this.micEnabled = !this.micEnabled;
    writeFlag(MIC_KEY, this.micEnabled);
    this.ui.update({ micEnabled: this.micEnabled });
    log.info("stream microphone toggled", { enabled: this.micEnabled });
  }

  private async unlockAudio() {
    if (this.unlocked) return;
    this.unlocked = true;
    const reference = await this.player.unlock();
    this.mic?.setReferenceStream(reference);
    log.debug("audio unlocked", { hasReference: Boolean(reference) });
  }

  // ---- language -----------------------------------------------------------

  /** What a single-language recognizer is asked to hear: never "auto". */
  private recognizerLang(): string {
    if (this.lang !== "auto") return this.lang;
    const nav = navigator.language || "";
    const match = this.languages.find((code) => nav.toLowerCase().startsWith(code));
    const code = match ?? this.languages[0] ?? "fr";
    return regionalize(code);
  }

  /** The language sent with a transcript; undefined lets the daemon decide. */
  private transcriptLang(): string | undefined {
    return this.lang === "auto" ? undefined : this.lang;
  }

  private cycleLanguage() {
    const options = [...this.languages.map(regionalize), "auto"];
    const index = options.indexOf(this.lang);
    this.setLanguage(options[(index + 1) % options.length], true);
  }

  private setLanguage(next: string, persist: boolean) {
    if (next === this.lang) return;
    this.lang = next;
    if (persist) {
      writeString(LANG_KEY, next);
      writeString(VOICE_PLUGIN_LANG_KEY, next);
      if (next !== "auto") writeString(V2_VOICE_LANG_KEY, next);
      // Keep the shared selector in step so the voice plugin follows too.
      const select = document.querySelector<HTMLSelectElement>(VOICE_PLUGIN_SELECT);
      if (select && select.value !== next && [...select.options].some((o) => o.value === next)) {
        select.value = next;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    this.player.setLang(this.recognizerLang());
    if (this.recognizer) {
      this.recognizer.restartWithLang(this.recognizerLang());
    }
    this.link.send({ type: "prefs", sessionID: this.sessionID, lang: this.transcriptLang() });
    this.ui.update({ lang: next });
    log.info("language", { lang: next, recognizer: this.recognizerLang() });
  }

  /** Follow the opencode-web-voice selector when that plugin is present. */
  private watchVoicePluginSelector() {
    const hook = () => {
      const select = document.querySelector<HTMLSelectElement>(VOICE_PLUGIN_SELECT);
      if (!select || select === this.voicePluginSelect) return;
      this.voicePluginSelect = select;
      select.addEventListener("change", () => {
        const value = select.value || "auto";
        writeString(LANG_KEY, value);
        this.setLanguage(value, false);
      });
      // The selector may appear after we resolved the preference: adopt its value.
      if (select.value && select.value !== this.lang) this.setLanguage(select.value, false);
    };
    hook();
    new MutationObserver(hook).observe(document.documentElement, { childList: true, subtree: true });
  }

  // ---- live mode ----------------------------------------------------------

  private async toggleLive(force?: boolean) {
    const next = force ?? !this.live;
    if (next === this.live) return;
    this.live = next;
    // Invalidate every callback issued by the previous listening session. A
    // transcript still in flight must never re-arm the daemon after live off.
    const epoch = ++this.listenEpoch;
    writeFlag(LIVE_KEY, next);
    this.ui.update({ live: next, state: next ? "listening" : "idle" });
    this.updateSessionBadge();
    if (next) {
      this.link.send({ type: "live", sessionID: this.sessionID, enabled: true, directory: this.directory, lang: this.transcriptLang(), ...this.currentUiMeta() });
      await this.unlockAudio();
      await this.startListening(epoch);
    } else {
      // Stop the local loop FIRST, then tell the daemon. Any STT result that was
      // already travelling is discarded by the epoch guard in onUtterance.
      await this.stopListening();
      this.player.cancel();
      this.link.send({ type: "live", sessionID: this.sessionID, enabled: false, directory: this.directory, lang: this.transcriptLang() });
    }
  }

  private toggleMute() {
    this.muted = !this.muted;
    writeFlag(MUTE_KEY, this.muted);
    if (this.muted) this.player.cancel();
    this.link.send({ type: "prefs", sessionID: this.sessionID, muted: this.muted });
    this.ui.update({ muted: this.muted });
  }

  private async startServerMic(epoch = this.listenEpoch) {
    if (this.mic) {
      const prev = this.mic;
      this.mic = undefined;
      await prev.stop().catch(() => undefined);
    }
    if (epoch !== this.listenEpoch || !this.live || !this.serverEars) return;
    const reference = await this.player.unlock();
    if (epoch !== this.listenEpoch || !this.live || !this.serverEars) return;
    this.mic = new Microphone(
      { referenceStream: reference },
      {
        onSpeechStart: () => {
          // Energy alone is not a decision; give immediate visual feedback when listening.
          if (!this.player.isPlaying) this.ui.showInterim("🎤 …");
          this.ui.update({ state: this.player.isPlaying ? "speaking" : "listening" });
        },
        onSpeechConfirmed: () => this.onBargeIn(),
        onUtterance: (blob, meta) => void this.onUtterance(blob, meta),
        onSilence: () => {
          if (!this.serverEars) this.recognizer?.commitInterim();
          if (!this.player.isPlaying) this.ui.update({ state: "listening" });
        },
        onLevel: (level) => this.ui.setLevel(level),
        onError: (err) => log.warn("microphone error", err),
        onLoopback: (active) => this.player.setLoopbackActive(active),
        onUtteranceDiscarded: (confirmed) => {
          if (confirmed && this.player.isPaused) this.scheduleFalseBargeResume(200);
        },
      },
    );
    await this.mic.start().catch(() => {
      this.mic = undefined;
    });
  }

  private async startListening(epoch = this.listenEpoch) {
    await this.refreshStatus();
    if (epoch !== this.listenEpoch || !this.live) return;
    if (this.serverEars) {
      await this.startServerMic(epoch);
      if (epoch !== this.listenEpoch || !this.live) return;
      // Start browser recognition in parallel for live interim preview on desktop while Hex finalizes.
      if (BrowserRecognizer.supported) {
        this.startBrowserRecognitionSync();
        log.info("using daemon transcription + browser live interim", {
          lang: this.recognizerLang(),
          biasing: this.recognizer?.supportsBiasing,
          onDevice: this.recognizer?.supportsOnDevice,
        });
      } else {
        log.info("using daemon transcription");
      }
      return;
    }
    // Browser STT mode (e.g. headless server without Hex, or stt:web):
    // NEVER open getUserMedia alongside SpeechRecognition — Android Chrome & PipeWire
    // lock the mic exclusively to getUserMedia, starving webkitSpeechRecognition of audio.
    if (this.mic) {
      const prev = this.mic;
      this.mic = undefined;
      await prev.stop().catch(() => undefined);
    }
    if (BrowserRecognizer.supported) {
      this.startBrowserRecognitionSync();
      log.info("using browser recognition (exclusive mic)", {
        lang: this.recognizerLang(),
        biasing: this.recognizer?.supportsBiasing,
        onDevice: this.recognizer?.supportsOnDevice,
      });
    } else {
      log.warn("no server STT and browser SpeechRecognition unsupported");
    }
  }

  private async stopListening() {
    this.recognizer?.stop();
    this.recognizer = undefined;
    await this.mic?.stop();
    this.mic = undefined;
    for (const controller of this.pendingTranscripts) controller.abort();
    this.pendingTranscripts.clear();
    this.ui.setLevel(0);
  }

  /**
   * The one local decision: the user is talking over us, so stop the audio
   * immediately. What they meant is the streamer's problem, not ours.
   */
  private onBargeIn() {
    if (!this.player.isPlaying) return;
    const heard = this.player.interrupt();
    this.interruptedAt = Date.now();
    this.interruptedHeard = heard;
    this.mic?.setDucked(false);
    this.ui.update({ state: "interrupted" });
    this.link.send({ type: "barge_in", sessionID: this.sessionID, spokenOver: heard });
    // If no words follow, pick up where we stopped — but NEVER resume while user is still speaking or Hex is transcribing.
    this.scheduleFalseBargeResume(FALSE_BARGE_IN_MS);
  }

  private scheduleFalseBargeResume(delayMs: number) {
    if (this.falseBargeTimer) window.clearTimeout(this.falseBargeTimer);
    this.falseBargeTimer = window.setTimeout(() => {
      this.falseBargeTimer = undefined;
      if (this.interruptedAt === 0 && !this.player.isPaused) return;
      if (this.mic?.isSpeaking || this.pendingTranscripts.size > 0) {
        this.scheduleFalseBargeResume(350);
        return;
      }
      this.resumePlaybackNow();
    }, delayMs);
  }

  private resumePlaybackNow() {
    if (this.falseBargeTimer) window.clearTimeout(this.falseBargeTimer);
    this.falseBargeTimer = undefined;
    log.debug("false barge-in, resuming");
    this.interruptedAt = 0;
    this.interruptedHeard = "";
    this.link.send({ type: "barge_in_false", sessionID: this.sessionID });
    this.player.resume();
    this.ui.update({ state: this.player.isPlaying || this.player.pending > 0 ? "speaking" : "listening" });
  }

  private consumeBargeIn(): { bargeIn: boolean; spokenOver?: string } {
    if (!this.interruptedAt) return { bargeIn: false };
    const spokenOver = this.interruptedHeard;
    this.interruptedAt = 0;
    this.interruptedHeard = "";
    if (this.falseBargeTimer) window.clearTimeout(this.falseBargeTimer);
    this.falseBargeTimer = undefined;
    return { bargeIn: true, spokenOver };
  }

  private async onUtterance(blob: Blob, meta: { durationMs: number; startedDuringPlayback: boolean }, epoch = this.listenEpoch) {
    // With the browser recognizer running, audio segmentation is only used for
    // barge-in timing; the transcript comes from the recognizer itself.
    // An epoch mismatch means live was toggled while STT was in flight: drop it.
    // A disabled mic means the user may speak but nothing is recorded or sent.
    if (!this.micEnabled) return;
    if (epoch !== this.listenEpoch || !this.live || !this.serverEars) return;
    const context = this.consumeBargeIn();
    const bargeIn = context.bargeIn || meta.startedDuringPlayback || this.player.isPaused;
    const controller = new AbortController();
    this.pendingTranscripts.add(controller);
    this.ui.update({ state: "thinking" });
    let shouldCheckResume = false;
    try {
      const uiMeta = this.currentUiMeta();
      const result = await postAudio(
        blob,
        { sessionID: this.sessionID, directory: this.directory, lang: this.transcriptLang(), bargeIn, spokenOver: context.spokenOver, apply: true, ...uiMeta },
        controller.signal,
      );
      // Live may have been switched off while the daemon was transcribing.
      // Never let such a late result revive audio or the session.
      if (epoch !== this.listenEpoch || !this.live) return;
      if (!result.text || result.decision === "echo" || result.decision === "quiet") {
        log.debug("stt utterance did not interrupt", { text: result.text?.slice(0, 60), decision: result.decision });
        if (!result.text) this.ui.showInterim("");
        shouldCheckResume = bargeIn || this.player.isPaused;
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        log.warn("transcription failed", err);
        this.serverEars = false;
        this.ui.update({ serverEars: false });
        // Fall back to the browser recognizer for the rest of the session.
        if (!this.recognizer && BrowserRecognizer.supported && this.live) await this.startBrowserRecognition();
        shouldCheckResume = this.player.isPaused;
      }
    } finally {
      this.pendingTranscripts.delete(controller);
      if (shouldCheckResume && this.player.isPaused) {
        if (!this.mic?.isSpeaking && this.pendingTranscripts.size === 0) {
          this.resumePlaybackNow();
        } else {
          if (!this.interruptedAt) this.interruptedAt = Date.now();
          this.scheduleFalseBargeResume(350);
        }
      }
    }
  }

  /** True when browser recognition heard the agent's own voice, not the user. */
  private isAgentEcho(text: string): boolean {
    return isAgentEcho(text, this.recentSpoken, this.player.isPlaying, this.lastSpokeAt, Date.now());
  }

  private startBrowserRecognitionSync() {
    if (this.recognizer) return;
    this.recognizer = new BrowserRecognizer({
      onFinal: (text) => {
        if (!this.micEnabled) return;
        if (this.isAgentEcho(text)) {
          log.debug("dropped agent echo from browser STT", { text: text.slice(0, 80) });
          this.ui.showInterim("");
          return;
        }
        if (this.serverEars) {
          this.ui.showInterim(text);
          return;
        }
        void this.submitTranscript(text, this.consumeBargeIn());
      },
      onInterim: (text) => {
        if (!this.micEnabled) return;
        this.ui.showInterim(this.isAgentEcho(text) ? "" : text);
      },
      onError: (error) => log.debug("recognizer", error),
    });
    this.recognizer.setLang(this.recognizerLang());
    this.recognizer.start();
  }

  private async startBrowserRecognition() {
    this.startBrowserRecognitionSync();
    log.info("switched to browser recognition", { lang: this.recognizerLang() });
  }

  private async submitTranscript(text: string, context: { bargeIn: boolean; spokenOver?: string }) {
    if (!text.trim() || !this.live) return;
    // Pause playback if still speaking; the daemon will send `cancel` (real user intent)
    // or `resume` (if semantic/triage check sees echo or noise), preserving full TTS.
    if (this.player.isPlaying && !context.bargeIn) {
      const heard = this.player.interrupt();
      context = { bargeIn: true, spokenOver: heard || context.spokenOver };
    }
    this.ui.update({ state: "thinking" });
    const meta = this.currentUiMeta();
    this.link.send({
      type: "transcript",
      sessionID: this.sessionID,
      text,
      bargeIn: context.bargeIn,
      spokenOver: context.spokenOver,
      // The browser recognizer always ran in one concrete language.
      lang: this.recognizerLang(),
      directory: this.directory,
      ...meta,
    });
  }

  // ---- daemon messages ----------------------------------------------------

  /** Session carried by a daemon message, if any. */
  private messageSessionID(msg: ServerMessage): string | undefined {
    if ("sessionID" in msg) return msg.sessionID;
    if (msg.type === "speak") return msg.utterance.sessionID;
    return undefined;
  }

  private async injectIntoRuneComposer(text: string): Promise<boolean> {
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const findPromptTextarea = (): HTMLTextAreaElement | null =>
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"]:not([inert])') ??
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Text input"]:not([inert])') ??
      document.querySelector<HTMLTextAreaElement>("[data-rune-a11y] textarea:not([inert])") ??
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"], textarea[aria-label="Text input"]');
    const activatePrompt = () => {
      // Mobile Rune Web mounts an a11y `<div role="textbox" aria-label="Prompt">`
      // before activating the hidden textarea (which starts inert as "Text input").
      const textbox =
        document.querySelector<HTMLElement>('[role="textbox"][aria-label="Prompt"]') ??
        document.querySelector<HTMLElement>('[data-rune-a11y] [role="textbox"]');
      if (textbox) {
        textbox.click();
        textbox.focus?.();
        return;
      }
      const promptBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-rune-a11y] button')].find(
        (b) => (b.getAttribute("aria-label") || b.textContent || "").trim().toLowerCase() === "prompt",
      );
      if (promptBtn) promptBtn.click();
      else document.getElementById("composer")?.click();
    };
    try {
      const a11yButtons = () => [...document.querySelectorAll<HTMLButtonElement>('[data-rune-a11y] button')];
      let ta = findPromptTextarea();
      if (!ta || ta.hasAttribute("inert") || document.activeElement !== ta) {
        activatePrompt();
        await sleep(120);
        ta = findPromptTextarea();
      }
      if (!ta) {
        log.warn("in-page inject: Rune textarea not found");
        return false;
      }
      let accepted = false;
      for (let pasteAttempt = 0; pasteAttempt < 5; pasteAttempt++) {
        ta = findPromptTextarea() ?? ta;
        if (ta.hasAttribute("inert")) {
          activatePrompt();
          await sleep(100);
          ta = findPromptTextarea() ?? ta;
        }
        ta.removeAttribute("inert");
        ta.style.pointerEvents = "auto";
        ta.focus();
        await sleep(pasteAttempt === 0 ? 50 : 90);
        ta.dispatchEvent(new KeyboardEvent("keydown", { key: "a", code: "KeyA", ctrlKey: true, bubbles: true, cancelable: true }));
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        const pasteEv = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
        accepted = !ta.dispatchEvent(pasteEv);
        if (accepted) break;
        activatePrompt();
        await sleep(100);
      }
      if (!accepted) {
        log.warn("in-page inject: Rune did not accept paste event", { chars: text.length });
        return false;
      }
      // Let Rune commit the pasted text into its WASM composer state and arm Send.
      await sleep(220);
      for (let attempt = 0; attempt < 3; attempt++) {
        for (let i = 0; i < 15; i++) {
          const sendBtn = a11yButtons().find((b) => (b.getAttribute("aria-label") || b.textContent || "").trim().toLowerCase() === "send");
          const ready = sendBtn && !sendBtn.disabled && (sendBtn.getAttribute("aria-disabled") !== "true" || i >= 8);
          if (ready) {
            sendBtn.click();
            await sleep(450);
            if (location.href.includes("session=") || !ta.value.trim()) {
              log.info("in-page inject submitted via Send button", { chars: text.length, accepted, attempt });
              return true;
            }
            break;
          }
          await sleep(60);
        }
        await sleep(180);
      }
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      ta.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      log.info("in-page inject submitted via Enter fallback", { chars: text.length, accepted });
      return true;
    } catch (err) {
      log.error("in-page inject failed", err);
      return false;
    }
  }

  private onServerMessage(msg: ServerMessage) {
    // A ghost streamer speaking for a session we are not following must never
    // reach the player. `navigate` is the one legitimate cross-session message:
    // it moves the cockpit onto the session the daemon just created for us.
    const sid = this.messageSessionID(msg);
    if (sid && sid !== this.sessionID && msg.type !== "navigate") {
      log.debug("dropped daemon message for another session", { type: msg.type, sessionID: sid, following: this.sessionID });
      return;
    }
    switch (msg.type) {
      case "hello":
      case "status": {
        const agents = msg.status.agents;
        if (agents && (agents.length !== canonicalAgents.length || agents.some((a, i) => a.id !== canonicalAgents[i]?.id))) {
          canonicalAgents = agents;
          normalizeModelSelection(agents);
          this.syncMeta(true);
        }
        this.serverVoice = msg.status.tts.ready;
        this.applySttStatus(msg.status.stt);
        if (msg.status.speech?.languages?.length) this.languages = msg.status.speech.languages;
        const snap = msg.status.sessions.find((s) => s.sessionID === this.sessionID);
        let noDelegatePending = true;
        if (!this.sessionID && msg.status.defaultNoDelegate !== undefined) {
          this.noDelegate = msg.status.defaultNoDelegate;
          writeFlag(NO_DELEGATE_KEY, this.noDelegate);
          noDelegatePending = false;
        } else if (snap?.noDelegate !== undefined) {
          this.noDelegate = snap.noDelegate;
          noDelegatePending = false;
        }
        this.ui.update({ connected: msg.status.opencode.connected, serverVoice: this.serverVoice, serverEars: this.serverEars, sttEngine: this.sttEngine, sttMode: this.sttMode, sttAvailable: this.sttAvailable, noDelegate: this.noDelegate, noDelegatePending });
        return;
      }
      case "state": {
        if (msg.sessionID !== this.sessionID) return;
        if (msg.noDelegate !== undefined) {
          this.noDelegate = msg.noDelegate;
          this.ui.update({ noDelegate: this.noDelegate, noDelegatePending: false });
        }
        this.ui.update({ state: msg.state });
        return;
      }
      case "history": {
        if (msg.sessionID !== this.sessionID) return;
        this.ui.loadHistory(msg.entries);
        return;
      }
      case "speak": {
        if (!this.live) return;
        if (this.muted && msg.utterance.kind !== "blocked") return;
        this.player.enqueue(msg.utterance);
        return;
      }
      case "cancel": {
        this.player.cancel({ utteranceId: msg.utteranceId, streamId: msg.streamId });
        return;
      }
      case "resume": {
        this.player.resume();
        return;
      }
      case "heard": {
        this.ui.showHeard(msg.raw, msg.corrected, msg.decision);
        return;
      }
      case "inject_pending": {
        this.ui.showInject(msg.injectId, msg.text, msg.mode, msg.executeAt);
        return;
      }
      case "inject_done": {
        this.ui.hideInject(msg.ok ? undefined : msg.error === "cancelled" ? "cancelled" : `failed: ${msg.error ?? ""}`);
        return;
      }
      case "inject_composer": {
        // On remote mobile browsers (and anywhere CDP isn't attached), drive Rune's
        // real hidden IME textarea via `ClipboardEvent('paste')` + clicking the
        // native `[data-rune-a11y] button` "Send" so the phone's own web app creates
        // the session with zero daemon-side orphan/zombie sessions.
        log.info("in-page composer inject requested", { chars: msg.text.length });
        void this.injectIntoRuneComposer(msg.text);
        return;
      }
      case "lexicon": {
        this.recognizer?.setPhrases(msg.phrases);
        log.debug("lexicon received", { terms: msg.phrases.length });
        return;
      }
      case "navigate": {
        this.followNavigation(msg.sessionID, msg.directory, msg.url);
        return;
      }
      case "control": {
        this.applyControl(msg.action, msg.sessionID);
        return;
      }
      case "error": {
        // `no_directory` is the daemon refusing live on the new-session page.
        // Release the local latch so the button and state stop lying.
        if (msg.message === "no_directory") {
          // The draft workspace is not rendered yet. Keep the user's live
          // request armed: syncSession() will re-send `live` with the directory
          // as soon as it can read it from the draft panel. Turning live off
          // here was what left the cockpit stuck in "à l'écoute" forever.
          log.warn("live armed, waiting for the workspace directory");
          this.ui.update({ noDir: true, state: "listening" });
          this.updateSessionBadge();
          return;
        }
        log.warn("daemon error", msg.message);
        if (msg.message) this.ui.showError(msg.message);
        return;
      }
      default:
        return;
    }
  }

  private applyControl(action: string, sessionID = "") {
    switch (action) {
      case "mute":
        this.muted = true;
        writeFlag(MUTE_KEY, true);
        this.player.cancel();
        this.ui.update({ muted: true });
        return;
      case "unmute":
        this.muted = false;
        writeFlag(MUTE_KEY, false);
        this.ui.update({ muted: false });
        return;
      case "stop":
        this.player.cancel();
        return;
      case "slower":
        this.player.setRate(0.85);
        return;
      case "faster":
        this.player.setRate(1.2);
        return;
      case "digest":
        this.digest = true;
        this.ui.update({ digest: true });
        return;
      case "full":
        this.digest = false;
        this.ui.update({ digest: false });
        return;
      case "no_delegate":
        this.noDelegate = true;
        if (!sessionID) writeFlag(NO_DELEGATE_KEY, true);
        this.ui.update({ noDelegate: true, noDelegatePending: false });
        return;
      case "delegate":
        this.noDelegate = false;
        if (!sessionID) writeFlag(NO_DELEGATE_KEY, false);
        this.ui.update({ noDelegate: false, noDelegatePending: false });
        return;
      default:
        return;
    }
  }

  /**
   * The daemon created a session for us. Move the page onto it without a
   * reload, so the microphone and the audio graph survive; if the app's router
   * does not follow, load the address outright rather than leave the user
   * looking at a page that no longer matches the conversation.
   */
  private followNavigation(sessionID: string, directory: string, url: string) {
    const targetUrl = resolveSessionTargetUrl(sessionID, url);
    log.info("following the new session", { sessionID, directory, url: targetUrl });
    this.sessionID = sessionID;
    if (directory && directory !== this.directory) {
      this.directory = directory;
      this.refreshDirState();
    }
    if (sessionIdFromLocation() === sessionID) return;
    try {
      history.pushState({}, "", targetUrl);
      window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    } catch (err) {
      log.warn("pushState refused, loading the address", err);
      location.assign(targetUrl);
      return;
    }
    // A router that ignored the event leaves the old view in place; the URL is
    // the only thing we can check, so check it and fall back to a real load.
    window.setTimeout(() => {
      if (this.destroyed) return;
      if (sessionIdFromLocation() !== sessionID) {
        log.warn("the app did not follow, loading the address");
        location.assign(targetUrl);
      }
    }, 900);
  }

  /** Read-only cockpit state, used by the browser verification hook. */
  debugState(): Record<string, unknown> {
    return {
      sessionID: this.sessionID,
      live: this.live,
      muted: this.muted,
      micEnabled: this.micEnabled,
      digest: this.digest,
      noDelegate: this.noDelegate,
      lang: this.lang,
      serverEars: this.serverEars,
      sttEngine: this.sttEngine,
      sttMode: this.sttMode,
      sttAvailable: this.sttAvailable,
      micPresent: Boolean(this.mic),
      recognizerPresent: Boolean(this.recognizer),
    };
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    void this.stopListening();
    this.player.destroy();
    this.link.close();
    this.ui.destroy();
  }
}

/** OpenCode Web routes are `/:dir/session/:id` and `/session/:id`. */
export function sessionIdFromLocation(
  pathname = typeof location !== "undefined" ? location.pathname : "",
  search = typeof location !== "undefined" ? location.search : "",
  hash = typeof location !== "undefined" ? location.hash : "",
): string {
  // The visible conversation is the path. A stale `?session=` query must never
  // override it — that was how voice ended up in a different session.
  const match = `${pathname}${hash}`.match(/\/session\/([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);
  const query = new URLSearchParams(search).get("session");
  return query || "";
}

/**
 * The workspace the page is looking at. Older OpenCode Web layouts put it in
 * the path as base64 (`/:dir/session`); current ones keep a client-side draft
 * instead (see `directoryFromDraft` below), so the path alone is checked first
 * and the draft store second.
 */
export function directoryFromLocation(pathname = location.pathname): string {
  const match = pathname.match(/^\/([^/]+)\/session(?:\/|$)/);
  if (!match) return "";
  return decodeBase64(match[1]);
}

const TABS_KEY = "opencode.window.browser.dat:tabs";
const TABS_INFO_KEY = "opencode.window.browser.dat:tabs.info";
const TABS_RECENT_KEY = "opencode.window.browser.dat:tabs.recent";

/**
 * On the new-session page OpenCode Web V2 renders the workspace path as a leaf
 * `<p>` in the draft panel. The URL carries neither `/session/` nor `?draftId=`,
 * and the `tabs` store holds no `directory` for a draft — the rendered label is
 * the only reliable source, exactly as the composer labels are for agent/model.
 */
export function directoryFromDom(): string {
  if (typeof document === "undefined") return "";
  const panel = document.getElementById("panel-body") ?? document;
  for (const el of panel.querySelectorAll("p")) {
    if (el.children.length) continue;
    const text = (el.textContent ?? "").trim();
    // An absolute filesystem path, never one of our own injected nodes.
    if (/^\/[^\s]+$/.test(text) && !el.closest("[data-opencode-stream]")) return text;
  }
  return "";
}

function resolveWorkspaceDirectory(sessionID: string): string {
  return (
    directoryFromLocation() ||
    directoryFromDraft() ||
    directoryFromRuneTabs(sessionID) ||
    directoryFromV2Tabs(sessionID) ||
    directoryFromDom()
  );
}

/**
 * OpenCode Web V2.6+ (Rune) keys each browser window's tab store by the window id
 * held in `sessionStorage` (`opencode.tab_window_id.*`). On the new-session screen,
 * the active draft's real `directory` lives in that window's `dat:tabs` entry
 * referenced by `dat:tabs.recent` (`draft:<draftID>`).
 */
export function directoryFromRuneTabs(sessionID = sessionIdFromLocation()): string {
  try {
    if (typeof sessionStorage === "undefined" || typeof localStorage === "undefined") return "";
    let winId = "";
    for (let i = 0; i < sessionStorage.length; i++) {
      const k = sessionStorage.key(i);
      if (k && k.startsWith("opencode.tab_window_id.")) {
        winId = sessionStorage.getItem(k) ?? "";
        if (winId) break;
      }
    }
    if (!winId) return "";
    const prefix = `opencode.window.${winId}.dat:`;
    const rawInfo = localStorage.getItem(`${prefix}tabs.info`);
    const info: Record<string, { directory?: unknown }> = rawInfo
      ? (JSON.parse(rawInfo) as Record<string, { directory?: unknown }>)
      : {};
    if (sessionID) {
      const suffix = `/session/${encodeURIComponent(sessionID)}`;
      for (const [key, entry] of Object.entries(info)) {
        if (key.endsWith(suffix) && typeof entry?.directory === "string" && entry.directory.startsWith("/")) {
          return entry.directory;
        }
      }
    }
    const rawRecent = localStorage.getItem(`${prefix}tabs.recent`);
    const rawTabs = localStorage.getItem(`${prefix}tabs`);
    if (rawRecent) {
      const recent = JSON.parse(rawRecent) as { key?: unknown };
      if (typeof recent?.key === "string") {
        if (recent.key.startsWith("draft:") && rawTabs) {
          const draftID = recent.key.slice("draft:".length);
          const tabs = JSON.parse(rawTabs) as Array<{ type?: unknown; draftID?: unknown; directory?: unknown }>;
          const hit = Array.isArray(tabs)
            ? tabs.find((t) => t?.type === "draft" && t.draftID === draftID && typeof t.directory === "string" && t.directory.startsWith("/"))
            : undefined;
          if (hit && typeof hit.directory === "string") return hit.directory;
        }
        const entry = info[recent.key];
        if (!sessionID && typeof entry?.directory === "string" && entry.directory.startsWith("/")) {
          return entry.directory;
        }
      }
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * OpenCode V2 tracks open sessions and drafts in `tabs.info` keyed by
 * `${origin}\n${pathname}` and `tabs.recent`.
 */
export function directoryFromV2Tabs(
  sessionID = sessionIdFromLocation(),
  pathname = location.pathname,
  origin = location.origin,
): string {
  try {
    const rawInfo = localStorage.getItem(TABS_INFO_KEY);
    const info: Record<string, { directory?: unknown }> = rawInfo
      ? (JSON.parse(rawInfo) as Record<string, { directory?: unknown }>)
      : {};
    const exact = info[`${origin}\n${pathname}`];
    if (typeof exact?.directory === "string" && exact.directory.startsWith("/")) return exact.directory;
    if (sessionID) {
      const suffix = `/session/${encodeURIComponent(sessionID)}`;
      for (const [key, entry] of Object.entries(info)) {
        if (key.endsWith(suffix) && typeof entry?.directory === "string" && entry.directory.startsWith("/")) {
          return entry.directory;
        }
      }
    }
    // Bounded `tabs.recent` fallback: only when the recent tab is the page we
    // are actually on (same origin + pathname), i.e. the new-session page that
    // has no session id yet. The old global `tabs` fallback is gone — it could
    // name a DIFFERENT session's workspace.
    const rawRecent = localStorage.getItem(TABS_RECENT_KEY);
    if (rawRecent) {
      const recent = JSON.parse(rawRecent) as { key?: unknown };
      if (typeof recent?.key === "string" && recent.key === `${origin}\n${pathname}`) {
        const entry = info[recent.key];
        if (typeof entry?.directory === "string" && entry.directory.startsWith("/")) return entry.directory;
      }
    }
    return "";
  } catch {
    return "";
  }
}

export function resolveSessionTargetUrl(sessionID: string, fallbackUrl: string): string {
  const serverMatch = location.pathname.match(/^(\/server\/[^/]+)/);
  if (serverMatch) return `${serverMatch[1]}/session/${encodeURIComponent(sessionID)}`;
  try {
    if (localStorage.getItem(TABS_KEY) !== null || localStorage.getItem(TABS_INFO_KEY) !== null) {
      const bytes = new TextEncoder().encode(location.origin);
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      const slug = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return `/server/${slug}/session/${encodeURIComponent(sessionID)}`;
    }
  } catch {
    // ignore storage access issues
  }
  return fallbackUrl;
}

/**
 * The folder the new-session page is about to work in. OpenCode Web keeps it
 * in a client-side draft: `?draftId=` in the URL, entry in the tabs store
 * (`{ type: "draft", draftID, server, directory }`) — never in the path, so
 * the path regex above cannot see it. Read the store instead: synchronous,
 * available at startup and on every navigation.
 */
export function directoryFromDraft(search = location.search): string {
  const draftId = new URLSearchParams(search).get("draftId");
  if (!draftId) return "";
  try {
    const raw = localStorage.getItem(TABS_KEY);
    if (!raw) return "";
    const tabs: unknown = JSON.parse(raw);
    if (!Array.isArray(tabs)) return "";
    for (const tab of tabs) {
      if (!tab || typeof tab !== "object") continue;
      const entry = tab as { draftID?: unknown; draftId?: unknown; directory?: unknown };
      if (entry.draftID !== draftId && entry.draftId !== draftId) continue;
      // A real path, not a label: the daemon creates sessions in it.
      return typeof entry.directory === "string" && entry.directory.startsWith("/") ? entry.directory : "";
    }
    return "";
  } catch {
    return "";
  }
}

function decodeBase64(value: string): string {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const decoded = new TextDecoder().decode(bytes);
    // A real filesystem path, not an HTTP origin or route segment.
    return decoded.startsWith("/") ? decoded : "";
  } catch {
    return "";
  }
}

/**
 * Rune Web renders the active agent as "Choose agent: Build" on the composer
 * button. Return the part after the colon so the daemon gets a real agent id,
 * not a mock identity. A bare id ("build") passes through unchanged.
 */
export function parseAgentLabel(text: string, agents?: Array<{ id: string; name?: string }>): string | undefined {
  const catalog = agents ?? (typeof canonicalAgents === "undefined" ? [] : canonicalAgents);
  const value = text.replace(/^choose agent\s*:\s*/i, "").trim();
  if (!value || /^choose agent$/i.test(value) || !catalog.length) return undefined;
  const name = value.split(/[\s·,]+/)[0];
  // Canonical ids come from /api/agent; never emit an unverified label.
  return catalog.find((a) => a.id.toLowerCase() === name.toLowerCase() || a.name?.toLowerCase() === name.toLowerCase())?.id;
}

/**
 * Read the live agent and model currently selected in OpenCode Web V2's UI.
 *
 * OpenCode Web V2 keeps uncommitted changes on an existing session in
 * `localStorage` (`workspace:model-selection`) AND renders the active agent
 * and model labels in the composer buttons (`button[aria-label="Choose agent"]`
 * and `button[data-action="composer-model"]`) even on `/new-session` where
 * `workspace:model-selection` has not been written yet.
 */
export function resolveUiMeta(
  sessionID: string,
  directory: string,
): { agent?: string; model?: { providerID: string; modelID: string }; modelLabel?: string } {
  let agent: string | undefined;
  let model: { providerID: string; modelID: string } | undefined;
  let modelLabel: string | undefined;
  let domAgent: string | undefined;
  const agents = typeof canonicalAgents === "undefined" ? [] : canonicalAgents;

  try {
    if (typeof document !== "undefined") {
      // Rune Web renders the active agent as "Choose agent: Build" on a button
      // whose aria-label/description carries the label. Parse the name after the
      // colon so the daemon receives a real agent id, never a mock identity.
      const agentButton =
        document.querySelector<HTMLElement>('button[aria-label="Choose agent"]') ||
        document.querySelector<HTMLElement>('button[aria-label^="Choose agent"]') ||
        document.querySelector<HTMLElement>('button[aria-description^="Choose agent"]') ||
        document.querySelector<HTMLElement>('[data-component="prompt-agent-control"]');
      const agentText = agentButton?.textContent?.trim() || agentButton?.getAttribute("aria-label") || agentButton?.getAttribute("aria-description") || "";
      // Inlined (not a helper call): this function is extracted standalone by
      // the unit tests, so it cannot rely on an outer symbol.
      const parsed = agentText.replace(/^choose agent\s*:\s*/i, "").trim();
      const label = parsed.split(/[\s·,]+/)[0];
      domAgent = !parsed || /^choose agent$/i.test(parsed)
        ? undefined
        : agents.find((a) => a.id.toLowerCase() === label.toLowerCase() || a.name?.toLowerCase() === label.toLowerCase())?.id;
      const domModel = document.querySelector<HTMLElement>('button[data-action="composer-model"]')?.textContent?.trim();
      if (domModel) modelLabel = domModel;
    }
  } catch {
    // ignore DOM access issues in unit tests
  }

  try {
    const dirSlug = directory ? directory.replace(/[^a-zA-Z0-9]+/g, "-") : "";
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.endsWith(":workspace:model-selection")) keys.push(k);
    }
    keys.sort((a, b) => Number(Boolean(dirSlug && b.includes(dirSlug))) - Number(Boolean(dirSlug && a.includes(dirSlug))));
    for (const k of keys) {
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as {
        session?: Record<
          string,
          {
            agent?: string;
            choice?: { providerID?: string; modelID?: string };
            choices?: Record<string, { providerID?: string; modelID?: string }>;
          }
        >;
      };
      const sessions = parsed?.session;
      if (!sessions) continue;
      const entry = (sessionID && sessions[sessionID]) || (!sessionID && (sessions.new || sessions.default)) || undefined;
      if (!entry) continue;
      if (typeof entry.agent === "string" && entry.agent.trim() && agents.length) {
        const label = entry.agent.trim();
        agent = agents.find((a) => a.id.toLowerCase() === label.toLowerCase() || a.name?.toLowerCase() === label.toLowerCase())?.id;
      }
      const activeAgent = agent || domAgent;
      const chosen = entry.choice?.providerID && entry.choice?.modelID ? entry.choice : activeAgent ? entry.choices?.[activeAgent] : undefined;
      if (chosen?.providerID && chosen?.modelID) {
        model = { providerID: chosen.providerID, modelID: chosen.modelID };
      }
      break;
    }
  } catch {
    // ignore storage parse failures
  }

  if (!agent && domAgent) agent = domAgent;
  return {
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
    ...(modelLabel ? { modelLabel } : {}),
  };
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : value === "true";
  } catch {
    return fallback;
  }
}

function readRate(): number {
  const raw = Number(readString(RATE_KEY, "1"));
  return Number.isFinite(raw) && raw >= 0.6 && raw <= 2 ? raw : 1;
}

function writeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // storage blocked: the preference lives for this page only
  }
}

function readString(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeString(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // not persisted, still applied for this page
  }
}

/**
 * One language switch for both plugins: the opencode-web-voice selector and
 * its storage key are the source of truth when that plugin is installed. The
 * cockpit's own key only matters without it. Values are BCP-47 tags or "auto".
 */
export function resolveLanguagePreference(): string {
  const select = typeof document !== "undefined" ? document.querySelector<HTMLSelectElement>(VOICE_PLUGIN_SELECT) : null;
  if (select?.value) return select.value;
  const shared = readString(VOICE_PLUGIN_LANG_KEY, "");
  if (shared) return shared;
  const v2Voice = readString(V2_VOICE_LANG_KEY, "");
  if (v2Voice) return v2Voice;
  const own = readString(LANG_KEY, "");
  if (own) return own;
  return "auto";
}

/** "fr" -> "fr-FR" through ICU likely subtags; a full tag passes through. */
export function regionalize(code: string): string {
  if (code.includes("-")) return code;
  try {
    const locale = new Intl.Locale(code).maximize();
    return locale.region ? `${locale.language}-${locale.region}` : code;
  } catch {
    return code;
  }
}

const scope = globalThis as Global;
scope[STATE_KEY]?.destroy();
const app = new CockpitApp();
scope[STATE_KEY] = {
  destroy: () => app.destroy(),
  logs: () => log.records(),
  version: typeof __VERSION__ === "string" ? __VERSION__ : "dev",
  // Live debug hook: read the workspace exactly as the plugin resolves it, so a
  // browser check can validate the new-session flow before the user speaks.
  directory: () => resolveWorkspaceDirectory(sessionIdFromLocation()),
  state: () => app.debugState(),
};
void app.start();
