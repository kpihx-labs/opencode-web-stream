import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Daemon configuration. Precedence: environment > config file > defaults.
 * The file lives at ~/.config/opencode-web-stream/config.jsonc (or config.json,
 * override with OPENCODE_WEB_STREAM_CONFIG). Supports JSONC comments and trailing
 * commas. Every value has a working default so the daemon starts on a bare machine.
 */

export type Config = {
  host: string;
  port: number;
  dataDir: string;
  logLevel: "debug" | "info" | "warn" | "error";
  /** Main session agent used when the cockpit cannot report one (config default_agent: build). */
  defaultAgent: string;
  /** Optional trusted composer delivery through browser-proxy (CDP Input, isTrusted events). */
  browser: {
    /** Off by default: in-page inject_composer works on desktop, mobile, local and remote browsers. */
    cdp: boolean;
    proxy: string;
    profile: string;
    timeoutMs: number;
  };
  opencode: {
    url: string;
    username: string;
    password: string;
    /** Directories whose sessions the daemon may narrate; empty = all. */
    directories: string[];
  };
  decision: {
    enabled: boolean;
    /** Local OpenVINO or OpenAI-compatible small-model endpoint for <300ms triage. */
    url: string;
    model: string;
    timeoutMs: number;
  };
  streamer: {
    agent: string;
    model: string;
    /** Ordered list of "provider/model" candidates to try in order; empty = follow main session model. */
    models: string[];
    /** Abandon a beat the streamer has not answered within this budget. */
    beatTimeoutMs: number;
    /** A voice turn must be answered within this budget. */
    voiceTimeoutMs: number;
    /** Summarize the streamer session past this many prompts. */
    summarizeEveryPrompts: number;
    /** Wait this long before executing an injection so the cockpit can cancel it. */
    injectDelayMs: number;
    /** Repeat an unanswered permission or question after this delay (0 = never). */
    blockedRepeatMs: number;
    blockedRepeatMax: number;
  };
  beats: {
    windowMs: number;
    maxTools: number;
    ttlMs: number;
    inputChars: number;
    outputChars: number;
    /** Interval while main session is busy to send a live progress check-in (0 disables). */
    progressIntervalMs: number;
  };
  answer: {
    /** full = read the answer as it streams; digest = let the streamer summarize. */
    mode: "full" | "digest";
    /** Above this share of code characters the answer is digested even in full mode. */
    codeRatioForDigest: number;
    /** Spoken once when a code block is skipped. */
    codeNotice: string;
    tableNotice: string;
    minAnswerCharsForDigest: number;
  };
  /**
   * Languages spoken in the sessions. The session language is whatever the
   * user last spoke in, as reported by the recognizer or detected by Whisper;
   * it travels with every utterance so the right voice reads it. Per-sentence
   * language detectors were evaluated and rejected: on French sentences that
   * carry English identifiers they guess wrong with full confidence.
   */
  speech: {
    /** Two-letter codes, first is the default. */
    languages: string[];
    default: string;
  };
  stt: {
    /** "hex" (default local Orukeet), "browser" (online Web Speech), "url", or "auto". */
    mode: "auto" | "hex" | "browser" | "url";
    /** Hex binary path/name (default "hex"). */
    binary: string;
    /** OpenAI-compatible transcription endpoint; empty disables HTTP STT. */
    url: string;
    model: string;
    /** Two-letter code forced on the recognizer, or "auto" to let it detect. */
    language: string;
    promptTerms: number;
    timeoutMs: number;
  };
  tts: {
    /** "auto" uses custom url if set else built-in Edge TTS; "off" forces browser voice. */
    mode: "auto" | "edge" | "off";
    /** OpenAI-compatible speech endpoint; empty uses built-in Edge TTS when mode !== "off". */
    url: string;
    model: string;
    /** Fallback voice when no per-language voice matches. */
    voice: string;
    /** Voice per two-letter language code. */
    voices: Record<string, string>;
    format: "wav" | "mp3" | "opus" | "flac" | "pcm";
    speed: number;
    timeoutMs: number;
  };
  lexicon: {
    maxFiles: number;
    maxTerms: number;
    contextTerms: number;
    phraseTerms: number;
    candidateTerms: number;
    refreshDebounceMs: number;
  };
};

export const DEFAULTS: Config = {
  host: "127.0.0.1",
  port: 8765,
  dataDir: join(homedir(), ".local", "share", "opencode-web-stream"),
  logLevel: "debug",
  defaultAgent: "build",
  browser: {
    cdp: false,
    proxy: "browser-proxy",
    profile: "default",
    timeoutMs: 20000,
  },
  opencode: {
    url: "http://127.0.0.1:49374",
    username: "opencode",
    password: "",
    directories: [],
  },
  decision: {
    enabled: true,
    url: "http://127.0.0.1:11435/v1/systemone",
    model: "largha",
    timeoutMs: 0,
  },
  streamer: {
    agent: "streamer",
    model: "",
    models: [],
    beatTimeoutMs: 0,
    voiceTimeoutMs: 0,
    summarizeEveryPrompts: 80,
    injectDelayMs: 1500,
    blockedRepeatMs: 45000,
    blockedRepeatMax: 2,
  },
  beats: {
    windowMs: 2500,
    maxTools: 6,
    ttlMs: 9000,
    inputChars: 220,
    outputChars: 320,
    progressIntervalMs: 12000,
  },
  answer: {
    mode: "digest",
    codeRatioForDigest: 0.5,
    codeNotice: "",
    tableNotice: "",
    minAnswerCharsForDigest: 600,
  },
  speech: {
    languages: ["fr", "en"],
    default: "fr",
  },
  stt: {
    mode: "auto",
    binary: "hex",
    url: "",
    model: "orukeet",
    language: "auto",
    promptTerms: 60,
    timeoutMs: 0,
  },
  tts: {
    mode: "auto",
    url: "",
    model: "kokoro",
    voice: "fr-FR-DeniseNeural",
    voices: { fr: "fr-FR-DeniseNeural", en: "en-US-JennyNeural" },
    format: "mp3",
    speed: 1.08,
    timeoutMs: 0,
  },
  lexicon: {
    maxFiles: 6000,
    maxTerms: 4000,
    contextTerms: 300,
    phraseTerms: 100,
    candidateTerms: 8,
    refreshDebounceMs: 4000,
  },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OPENCODE_WEB_STREAM_CONFIG) return env.OPENCODE_WEB_STREAM_CONFIG;
  const base = join(homedir(), ".config", "opencode-web-stream");
  const jsonc = join(base, "config.jsonc");
  if (existsSync(jsonc)) return jsonc;
  return join(base, "config.json");
}

/** Strip JSONC comments (//, /* *\/) and trailing commas while preserving strings. */
export function stripJsonc(src: string): string {
  let out = "";
  let inString = false;
  let inBlock = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (inBlock) {
      if (c === "*" && n === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") out += src[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      inBlock = true;
      i++;
      continue;
    }
    out += c;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, file?: string): Config {
  const path = file ?? configPath(env);
  let fromFile: DeepPartial<Config> = {};
  if (existsSync(path)) {
    fromFile = JSON.parse(stripJsonc(readFileSync(path, "utf8"))) as DeepPartial<Config>;
  }
  const merged = mergeConfig(DEFAULTS, fromFile);
  applyEnv(merged, env);
  return merged;
}

export function mergeConfig(base: Config, patch: DeepPartial<Config>): Config {
  const out = structuredClone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    const current = out[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      out[key] = { ...current, ...(value as Record<string, unknown>) };
    } else {
      out[key] = value;
    }
  }
  return out as unknown as Config;
}

function applyEnv(cfg: Config, env: NodeJS.ProcessEnv) {
  if (env.OPENCODE_WEB_STREAM_HOST) cfg.host = env.OPENCODE_WEB_STREAM_HOST;
  if (env.OPENCODE_WEB_STREAM_PORT) cfg.port = Number(env.OPENCODE_WEB_STREAM_PORT);
  if (env.OPENCODE_WEB_STREAM_DATA) cfg.dataDir = env.OPENCODE_WEB_STREAM_DATA;
  if (env.OPENCODE_WEB_STREAM_LOG) cfg.logLevel = env.OPENCODE_WEB_STREAM_LOG as Config["logLevel"];
  if (env.OPENCODE_DEFAULT_AGENT) cfg.defaultAgent = env.OPENCODE_DEFAULT_AGENT;
  if (env.OPENCODE_URL) cfg.opencode.url = env.OPENCODE_URL;
  else if (env.OPENCODE_WEB_PORT) cfg.opencode.url = `http://127.0.0.1:${env.OPENCODE_WEB_PORT}`;
  if (env.OPENCODE_WEB_STREAM_CDP_COMPOSER) cfg.browser.cdp = env.OPENCODE_WEB_STREAM_CDP_COMPOSER === "1" || env.OPENCODE_WEB_STREAM_CDP_COMPOSER.toLowerCase() === "true";
  if (env.OPENCODE_SERVER_PASSWORD) cfg.opencode.password = env.OPENCODE_SERVER_PASSWORD;
  if (env.OPENCODE_SERVER_USERNAME) cfg.opencode.username = env.OPENCODE_SERVER_USERNAME;
  if (env.OPENCODE_WEB_STREAM_MODEL) cfg.streamer.model = env.OPENCODE_WEB_STREAM_MODEL;
  if (env.OPENCODE_WEB_STREAM_MODELS) {
    cfg.streamer.models = env.OPENCODE_WEB_STREAM_MODELS.split(",").map((m) => m.trim()).filter(Boolean);
  }
  if (!Array.isArray(cfg.streamer.models)) cfg.streamer.models = [];
  cfg.streamer.models = cfg.streamer.models.map((m) => String(m).trim()).filter(Boolean);
  if (cfg.streamer.models.length === 0 && cfg.streamer.model.trim()) {
    cfg.streamer.models = [cfg.streamer.model.trim()];
  }
  if (env.OPENCODE_WEB_STREAM_AGENT) cfg.streamer.agent = env.OPENCODE_WEB_STREAM_AGENT;
  if (env.OPENCODE_WEB_STREAM_STT_URL !== undefined) cfg.stt.url = env.OPENCODE_WEB_STREAM_STT_URL;
  if (env.OPENCODE_WEB_STREAM_STT_MODE) cfg.stt.mode = env.OPENCODE_WEB_STREAM_STT_MODE as Config["stt"]["mode"];
  if (env.OPENCODE_WEB_STREAM_STT_BIN) cfg.stt.binary = env.OPENCODE_WEB_STREAM_STT_BIN;
  if (env.OPENCODE_WEB_STREAM_STT_MODEL) cfg.stt.model = env.OPENCODE_WEB_STREAM_STT_MODEL;
  if (env.OPENCODE_WEB_STREAM_TTS_URL !== undefined) cfg.tts.url = env.OPENCODE_WEB_STREAM_TTS_URL;
  if (env.OPENCODE_WEB_STREAM_TTS_VOICE) cfg.tts.voice = env.OPENCODE_WEB_STREAM_TTS_VOICE;
  if (env.OPENCODE_WEB_STREAM_STT_LANG) cfg.stt.language = env.OPENCODE_WEB_STREAM_STT_LANG;
  if (env.OPENCODE_WEB_STREAM_LANGUAGES) {
    cfg.speech.languages = env.OPENCODE_WEB_STREAM_LANGUAGES.split(",").map((l) => l.trim().toLowerCase()).filter(Boolean);
    cfg.speech.default = cfg.speech.languages[0] ?? cfg.speech.default;
  }
  cfg.speech.languages = cfg.speech.languages.map(shortLang);
  cfg.speech.default = shortLang(cfg.speech.default);
  cfg.opencode.url = cfg.opencode.url.replace(/\/+$/, "");
  if (!cfg.opencode.password) {
    cfg.opencode.password = readServicePassword(env);
  }
  if (env.OPENCODE_WEB_STREAM_DECISION_URL !== undefined) cfg.decision.url = env.OPENCODE_WEB_STREAM_DECISION_URL;
  if (env.OPENCODE_WEB_STREAM_DECISION_MODEL) cfg.decision.model = env.OPENCODE_WEB_STREAM_DECISION_MODEL;
  if (env.OPENCODE_WEB_STREAM_TTS_MODE) cfg.tts.mode = env.OPENCODE_WEB_STREAM_TTS_MODE as Config["tts"]["mode"];
}

/**
 * Locate the Basic-auth password of the running `opencode serve --service`.
 * OpenCode 2 writes it to XDG_STATE_HOME/opencode/service.json when the service
 * starts; older / manually configured installs keep it under
 * XDG_CONFIG_HOME/opencode/service.json. Check the live state file first so a
 * restarted service with a rotated password wins over an older config copy.
 */
export function readServicePassword(env: NodeJS.ProcessEnv = process.env): string {
  const xdgState = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const xdgConfig = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const candidates = [
    env.OPENCODE_SERVICE_JSON,
    join(xdgState, "opencode", "service.json"),
    join(xdgConfig, "opencode", "service.json"),
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as { password?: unknown };
      if (typeof parsed.password === "string" && parsed.password) return parsed.password;
    } catch {
      // ignore unreadable service file
    }
  }
  return "";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** "fr-FR" -> "fr"; anything unusable -> "". */
export function shortLang(tag: string | undefined): string {
  if (!tag) return "";
  const trimmed = tag.trim().toLowerCase();
  if (!trimmed || trimmed === "auto") return trimmed === "auto" ? "auto" : "";
  return trimmed.split(/[-_]/)[0].slice(0, 3);
}
