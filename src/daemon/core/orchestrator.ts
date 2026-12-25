import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  GlobalEnvelope,
  MessageInfo,
  Part,
  PermissionRequest,
  QuestionRequest,
  SessionInfo,
  SessionStatus,
  ToolPart,
} from "../../shared/opencode-events.js";
import { DELEGATION_DISABLED } from "../../shared/protocol.js";
import { isTextPart, isToolPart } from "../../shared/opencode-events.js";
import { MAX_UTTERANCE_CHARS, type ControlAction, type FeedEntry, type LiveState, type ServerMessage, type SessionSnapshot, type SpeechKind, type Utterance } from "../../shared/protocol.js";
import { shortLang, type Config } from "../config.js";
import type { Logger, ScopedLogger } from "../log.js";
import type { ComposerGateway } from "../transport/composer.js";
import { buildLexicon, type Lexicon } from "../lexicon/build.js";
import { candidatesFor, renderLexiconContext, topPhrases } from "../lexicon/match.js";
import { OpencodeClient } from "../opencode/client.js";
import type { DecisionEngine } from "../engines/decision.js";
import { BeatWindow, excerpt, renderBeat, type Beat } from "./beats.js";
import { ExecutionLedger } from "./ledger.js";
import type { Registry } from "./registry.js";
import { codeRatio, SentenceSplitter } from "./sentences.js";
import { StreamerSession } from "./streamer.js";
import { IncrementalSpeechReader, parseStreamerOutput, type Decision } from "./tokens.js";

/**
 * The brain. Consumes the OpenCode event bus, keeps one state machine per
 * session, asks the streamer for decisions, and emits speech and state to the
 * cockpits through the `Outbound` port. All timing policy (windows, TTLs,
 * delays) lives here; all judgement lives in the streamer.
 */

export type Outbound = {
  /** Send to every cockpit attached to the session. */
  toSession(sessionID: string, msg: ServerMessage): void;
  /** Update tracked directory for cockpits attached to a moved session. */
  updateDirectory?(sessionID: string, directory: string): void;
  /** Move every cockpit sitting on `from` onto `to`, then notify them. */
  rebind(from: string, to: string, msg: ServerMessage, directory?: string): void;
  /** Send to the cockpit currently elected speaker for the session (or a fallback in the directory). */
  speak(utterance: Utterance): void;
  /** Sessions in the same directory that have a live cockpit, for cross-session notices. */
  liveSessionsIn(directory: string): string[];
  /** Origin of the web app the cockpit for this session is running in (for trusted CDP input). */
  originFor?(sessionID: string): string | undefined;
  /** True when the active cockpit for this session is a remote mobile browser (Android/iOS). */
  isMobileFor?(sessionID: string): boolean;
  /** Push fresh status snapshots to all cockpits (used by voice-side control changes). */
  broadcastStatus?(): void;
};

type AnswerStream = {
  messageID: string;
  streamId: string;
  seq: number;
  splitter: SentenceSplitter;
  fed: Map<string, number>;
  fullText: string;
  startedAt: number;
  spokenSentences: number;
  suppressed: boolean;
};

type Pending =
  | { kind: "permission"; req: PermissionRequest; repeats: number; timer?: NodeJS.Timeout; askedAt: number }
  | { kind: "question"; req: QuestionRequest; repeats: number; timer?: NodeJS.Timeout; askedAt: number };

export type Session = {
  id: string;
  directory: string;
  title: string;
  parentID?: string;
  agent?: string;
  model?: { providerID: string; modelID: string };
  status: SessionStatus["type"];
  phase: LiveState;
  live: boolean;
  /** Explicit user intent: only a cockpit button sets this; STT never re-enables live. */
  liveRequested: boolean;
  userPrompt: string;
  userPromptAt: number;
  lastAnswer: string;
  todo?: string;
  beats: BeatWindow;
  answer?: AnswerStream;
  pending?: Pending;
  clarify?: { question: string; transcript: string; at: number };
  lastSpoken?: string;
  lastHeard?: { raw: string; corrected: string };
  prefs: { digest: boolean; muted: boolean; noDelegate: boolean };
  /** Two-letter code of the language the user last spoke in. */
  lang: string;
  userMessages: Set<string>;
  finishedAnswers: Set<string>;
  partTypes: Map<string, string>;
  streamer?: StreamerSession;
  streamerID?: string;
  inflightSpeech?: { reader: IncrementalSpeechReader; splitter: SentenceSplitter; streamId: string; seq: number; kind: SpeechKind; spoke: boolean };
  pendingInject?: { id: string; text: string; mode: "queue" | "interrupt"; timer: NodeJS.Timeout };
  retryAnnounced: boolean;
  injectedTexts: string[];
  lastBeatAt: number;
  recentFindings: string[];
  recentSpoken: Array<{ text: string; at: number }>;
  activeAnswerStreamId?: string;
  activeReplyStreamId?: string;
  ledger: ExecutionLedger;
  answerFinishTimer?: NodeJS.Timeout;
  progressTimer?: NodeJS.Timeout;
  lastPermissionRepliedAt?: number;
  lastQuestionRepliedAt?: number;
};

export class Orchestrator {
  readonly sessions = new Map<string, Session>();
  private readonly streamerIDs = new Map<string, string>(); // streamerID -> main session id
  private readonly lexicons = new Map<string, Lexicon>();
  private readonly lexiconBuilding = new Map<string, Promise<Lexicon>>();
  private readonly lexiconRefresh = new Map<string, NodeJS.Timeout>();
  private readonly log: ScopedLogger;
  private opencodeConnected = false;
  private lastOpencodeError?: string;
  /** Directories where a cockpit armed live before any session existed. */
  private readonly pendingLive = new Set<string>();
  /** Draft UI agent/model selection per directory before a new session materializes. */
  private readonly pendingMetaByDir = new Map<string, { agent?: string; model?: { providerID: string; modelID: string }; modelLabel?: string }>();
  /** Cached agent descriptions from OpenCode `/api/agent`. */
  private readonly agentDescriptions = new Map<string, string>();
  /** Canonical agent ids and display names from OpenCode `/api/agent`. */
  private agentCatalogCache: Array<{ id: string; name?: string }> = [];
  private agentsLoaded = false;
  /** Cached provider + model catalog for deterministic label -> {providerID, modelID} resolution. */
  private readonly modelLabelIndex = new Map<string, { providerID: string; modelID: string }>();
  private modelsLoadedAt = 0;

  constructor(
    private readonly cfg: Config,
    private readonly client: OpencodeClient,
    private readonly registry: Registry,
    private readonly out: Outbound,
    logger: Logger,
    private readonly decision?: DecisionEngine,
    private readonly composer?: ComposerGateway,
  ) {
    this.log = logger.scope("orchestrator");
  }

  // ---- connection state ----------------------------------------------------

  setConnected(connected: boolean, error?: string) {
    this.opencodeConnected = connected;
    this.lastOpencodeError = error;
  }

  get connection() {
    return { connected: this.opencodeConnected, url: this.client.baseUrl, lastError: this.lastOpencodeError };
  }

  // ---- session bookkeeping -------------------------------------------------

  private ensureSession(id: string, directory: string): Session {
    let s = this.sessions.get(id);
    if (s) {
      if (directory && !s.directory) s.directory = directory;
      return s;
    }
    const prefs = this.registry.prefs(id);
    s = {
      id,
      directory,
      title: "",
      status: "idle",
      phase: "idle",
      live: false,
      liveRequested: false,
      userPrompt: "",
      userPromptAt: 0,
      lastAnswer: "",
      beats: new BeatWindow(
        id,
        {
          windowMs: this.cfg.beats.windowMs,
          maxTools: this.cfg.beats.maxTools,
          inputChars: this.cfg.beats.inputChars,
          outputChars: this.cfg.beats.outputChars,
        },
        (beat) => this.onBeat(beat),
      ),
      prefs: {
        digest: prefs.digest ?? this.cfg.answer.mode === "digest",
        muted: prefs.muted ?? false,
        noDelegate: prefs.noDelegate ?? this.registry.prefs("*").noDelegate ?? false,
      },
      lang: this.registry.prefs(id).lang ?? this.cfg.speech.default,
      userMessages: new Set(),
      finishedAnswers: new Set(),
      partTypes: new Map(),
      retryAnnounced: false,
      injectedTexts: [],
      lastBeatAt: 0,
      recentFindings: [],
      recentSpoken: [],
      ledger: new ExecutionLedger(),
    };
    this.sessions.set(id, s);
    return s;
  }

  /** The top-most ancestor: child sessions (task subagents) feed their parent. */
  private root(s: Session): Session {
    let cur = s;
    let hops = 0;
    while (cur.parentID && hops++ < 8) {
      const parent = this.sessions.get(cur.parentID);
      if (!parent) break;
      cur = parent;
    }
    return cur;
  }

  private isStreamer(sessionID: string): boolean {
    if (this.streamerIDs.has(sessionID)) return true;
    const s = this.sessions.get(sessionID);
    return Boolean(s && (s.agent === this.cfg.streamer.agent || s.title.startsWith("🎙 streamer")));
  }

  /** Pre-build lexicon and hydrate session metadata on cockpit attach for zero-delay startup. */
  prewarm(sessionID: string, directory?: string, meta?: { agent?: string; model?: { providerID: string; modelID: string }; modelLabel?: string }) {
    if (directory) {
      void this.lexiconFor(directory);
      void this.ensureAgentDescriptions(directory);
    }
    if (!sessionID) {
      if (directory && (meta?.agent || meta?.model || meta?.modelLabel)) {
        const cur = this.pendingMetaByDir.get(directory) ?? {};
        this.pendingMetaByDir.set(directory, {
          agent: meta.agent ?? cur.agent,
          model: meta.model ?? cur.model,
          modelLabel: meta.modelLabel ?? cur.modelLabel,
        });
      }
      return;
    }
    if (this.isStreamer(sessionID)) return;
    const s = this.sessions.get(sessionID) ?? (directory ? this.ensureSession(sessionID, directory) : undefined);
    if (s) {
      if (!s.title && !s.lastAnswer) void this.hydrate(s);
      if (meta?.agent || meta?.model || meta?.modelLabel) void this.syncClientMeta(s, meta);
    }
  }

  snapshot(sessionID: string): SessionSnapshot | undefined {
    const s = this.sessions.get(sessionID);
    if (!s) return undefined;
    return {
      sessionID: s.id,
      title: s.title,
      directory: s.directory,
      state: s.phase,
      live: s.live,
      blocked: s.pending ? { kind: s.pending.kind, summary: this.pendingSummary(s.pending) } : undefined,
      lastSpoken: s.lastSpoken,
      lastHeard: s.lastHeard,
      lang: s.lang,
      agent: s.agent,
      model: s.model,
      digest: s.prefs.digest,
      noDelegate: s.prefs.noDelegate,
    };
  }

  snapshots(): SessionSnapshot[] {
    // Include non-live sessions so every cockpit viewing the same session sees
    // authoritative noDelegate updates without having to re-attach.
    return [...this.sessions.values()]
      .filter((s) => s.id && !this.isStreamer(s.id))
      .map((s) => this.snapshot(s.id)!)
      .filter(Boolean);
  }

  // ---- live toggling -------------------------------------------------------

  async setLive(
    sessionID: string,
    enabled: boolean,
    directoryHint?: string,
    lang?: string,
    meta?: { agent?: string; model?: { providerID: string; modelID: string }; modelLabel?: string },
  ): Promise<SessionSnapshot | undefined> {
    // The new-session page has no session yet. Live is armed against the
    // directory; the session itself is created the moment the user speaks.
    if (!sessionID) {
      if (!directoryHint) {
        this.log.warn("live on a new session without a directory");
        return undefined;
      }
      if (enabled) {
        this.pendingLive.add(directoryHint);
        if (meta?.agent || meta?.model || meta?.modelLabel) {
          const cur = this.pendingMetaByDir.get(directoryHint) ?? {};
          this.pendingMetaByDir.set(directoryHint, {
            agent: meta.agent ?? cur.agent,
            model: meta.model ?? cur.model,
            modelLabel: meta.modelLabel ?? cur.modelLabel,
          });
        }
        void this.lexiconFor(directoryHint);
        void this.ensureAgentDescriptions(directoryHint);
        this.log.info("live armed for a new session", { directory: directoryHint });
      } else {
        this.pendingLive.delete(directoryHint);
        this.discardVirtualSession(directoryHint);
      }
      return { sessionID: "", title: "", directory: directoryHint, state: enabled ? "listening" : "idle", live: enabled, lang: this.cfg.speech.default };
    }
    if (this.isStreamer(sessionID)) return undefined;
    let s = this.sessions.get(sessionID);
    if (!s) {
      const directory = (await this.resolveDirectory(sessionID)) || directoryHint;
      if (!directory) {
        this.log.warn("cannot resolve directory for session", { sessionID });
        return undefined;
      }
      s = this.ensureSession(sessionID, directory);
    }
    if (enabled === s.live) {
      if (enabled && (meta?.agent || meta?.model || meta?.modelLabel)) void this.syncClientMeta(s, meta);
      return this.snapshot(sessionID);
    }
    s.live = enabled;
    s.liveRequested = enabled;
    if (enabled) {
      this.log.info("live on", { sessionID, directory: s.directory });
      await Promise.all([this.hydrate(s), this.lexiconFor(s.directory), this.ensureAgentDescriptions(s.directory)]);
      if (this.isStreamer(sessionID)) {
        s.live = false;
        return undefined;
      }
      if (meta?.agent || meta?.model || meta?.modelLabel) {
        await this.syncClientMeta(s, meta);
      }
      this.setPhase(s, s.status === "busy" ? "thinking" : "listening");
      if (s.status === "busy") this.syncProgressTimer(s);
      void this.startStreamer(s);
    } else {
      this.log.info("live off", { sessionID });
      this.stopProgressTimer(s);
      s.beats.flush("phase");
      this.clearInject(s);
      s.streamer?.abortAll("live_off");
      s.inflightSpeech = undefined;
      this.out.toSession(s.id, { type: "cancel", sessionID: s.id });
      this.setPhase(s, "idle");
    }
    return this.snapshot(sessionID);
  }

  /** Fill title, agent, model, last prompt and answer from the server. */
  private async hydrate(s: Session) {
    try {
      let info = await this.client.getSession(s.id, s.directory).catch(async (err) => {
        // Stale client directoryHint: resolve the authoritative directory from OpenCode.
        const resolved = await this.resolveDirectory(s.id);
        if (resolved && resolved !== s.directory) {
          s.directory = resolved;
          return this.client.getSession(s.id, resolved);
        }
        throw err;
      });
      if (info.directory && info.directory !== s.directory) {
        // Align directory synchronously BEFORE startStreamer() runs so the streamer is never created in the wrong folder.
        s.directory = info.directory;
        if (s.streamer) await s.streamer.moveDirectory(info.directory);
      }
      this.applySessionInfo(s, info);
    } catch (e) {
      this.log.warn("hydrate: session lookup failed", { sessionID: s.id, error: e instanceof Error ? e.message : String(e) });
    }
    try {
      const msgs = await this.client.messages(s.id, s.directory, 40);
      let lastUserAt = 0;
      for (const m of msgs) {
        if (m.info.role === "user" && (m.info.time?.created ?? 0) >= lastUserAt) lastUserAt = m.info.time.created;
      }
      // Rebuild the current user turn's action ledger strictly from the last
      // prompt onward, so enabling live mid-session carries shell commands,
      // outputs and edits into [TURN ACTIONS] without stale history.
      // If the last prompt predates the fetch window, bound the cutoff to the
      // oldest fetched message (fail closed: never 0, which would admit stale
      // live tool events from earlier turns).
      s.ledger.setTurnStart(lastUserAt || msgs[0]?.info.time?.created || Date.now());
      for (const m of msgs) {
        const text = m.parts
          .filter((p) => isTextPart(p) && !(p as { synthetic?: boolean }).synthetic)
          .map((p) => (p as { text: string }).text)
          .join("\n")
          .trim();
        if (m.info.role === "user") {
          s.userMessages.add(m.info.id);
          if (text) {
            s.userPrompt = text;
            s.userPromptAt = m.info.time.created;
            s.ledger.setTask(text, m.info.time.created);
          }
        } else {
          // Only fall back to historical messages when live session metadata did not specify agent/model.
          if (!s.agent && m.info.agent) s.agent = m.info.agent;
          if (!s.model && m.info.model?.providerID) {
            s.model = m.info.model;
            s.streamer?.setMainModel(s.model);
          }
          if (text) s.lastAnswer = text;
        }
        for (const p of m.parts) {
          s.partTypes.set(p.id, p.type);
          if (isToolPart(p)) {
            const at = p.state.time?.end ?? p.state.time?.start ?? m.info.time.created;
            s.ledger.onTool(p, s.id, undefined, at);
            if (p.state.status === "completed" && p.state.output) {
              this.recordFinding(s, p.tool, p.state.output);
            }
          }
        }
      }
      s.ledger.setMeta({
        agent: s.agent,
        modelKey: s.model?.providerID ? `${s.model.providerID}/${s.model.modelID}` : undefined,
        directory: s.directory,
      });
    } catch (e) {
      this.log.warn("hydrate: messages lookup failed", { sessionID: s.id, error: e instanceof Error ? e.message : String(e) });
    }
    try {
      const status = await this.client.sessionStatus(s.directory);
      const st = status[s.id];
      if (st) {
        s.status = st.type;
        s.ledger.onStatus(s.id, true, st);
      }
    } catch {
      // status is optional
    }
  }

  private async resolveDirectory(sessionID: string): Promise<string | undefined> {
    if (!sessionID) return undefined;
    const known = this.sessions.get(sessionID)?.directory;
    if (known) return known;
    const bound = this.registry.binding(sessionID)?.directory;
    if (bound) return bound;
    // OpenCode 2 V2 `/api/session/:id` returns `location.directory` directly without needing a project scan.
    try {
      const direct = await this.client.getSession(sessionID, "");
      if (direct.directory) return direct.directory;
    } catch {
      // Fall back to project worktree scan (V1 / older servers).
    }
    try {
      const projects = await this.client.listProjects();
      for (const p of projects) {
        try {
          const info = await this.client.getSession(sessionID, p.worktree);
          return info.directory || p.worktree;
        } catch {
          // not in this project
        }
      }
    } catch (e) {
      this.log.warn("project listing failed", { error: e instanceof Error ? e.message : String(e) });
    }
    return undefined;
  }

  /** Cleanly dispose any leftover virgin-session virtual streamer so it never leaks into another session. */
  private discardVirtualSession(directory?: string) {
    const virtual = this.sessions.get("");
    const binding = this.registry.binding("");
    if (directory && virtual?.directory && virtual.directory !== directory) return;
    if (binding) {
      if (this.streamerIDs.get(binding.streamerID) === "") this.streamerIDs.delete(binding.streamerID);
      this.registry.unbind("");
    }
    this.registry.clearFeed("");
    if (virtual) {
      virtual.streamer?.dispose();
      this.sessions.delete("");
    }
  }

  /**
   * A voice turn on a virgin session used an in-memory virtual session (id "")
   * with a streamer bound to it. When the web app creates the real session,
   * move that binding onto the real id rather than leaving an orphan and
   * starting a second streamer. Strict guards prevent ever stealing a virtual
   * streamer into an unrelated or already-bound session or another directory.
   */
  private adoptVirtualStreamer(realID: string, expectedDir?: string): boolean {
    if (!realID || this.registry.binding(realID)) return false;
    const virtual = this.sessions.get("");
    if (!virtual) return false;
    if (expectedDir && virtual.directory && virtual.directory !== expectedDir) return false;
    const binding = this.registry.binding("");
    if (binding) {
      this.registry.unbind("");
      const aligned = expectedDir ? { ...binding, directory: expectedDir } : binding;
      this.registry.bind(realID, aligned);
      if (this.streamerIDs.get(binding.streamerID) === "") this.streamerIDs.set(binding.streamerID, realID);
    }
    this.registry.moveFeed("", realID);
    virtual.streamer?.dispose();
    this.sessions.delete("");
    this.log.info("virtual streamer adopted by web session", { sessionID: realID, streamer: binding?.streamerID });
    return Boolean(binding);
  }

  /**
   * Return the persisted cockpit feed history for a (main, streamer) session pair.
   * If the local feed cache is empty yet a bound streamer session already exists
   * on OpenCode, hydrate past voice/say turns directly from that streamer session.
   */
  async historyFor(sessionID: string): Promise<FeedEntry[]> {
    const existing = this.registry.feed(sessionID);
    if (existing.length > 0 || !sessionID) return existing;
    const binding = this.registry.binding(sessionID);
    if (!binding) return [];
    try {
      const msgs = await this.client.messages(binding.streamerID, binding.directory, 40);
      const hydrated: FeedEntry[] = [];
      for (const m of msgs) {
        const ts = m.info.time?.created ?? Date.now();
        const body = m.parts
          .filter((p) => isTextPart(p) && !(p as { synthetic?: boolean }).synthetic)
          .map((p) => (p as { text: string }).text)
          .join("\n")
          .trim();
        if (!body) continue;
        if (m.info.role === "user") {
          const voiceMatch = body.match(/^\[VOICE\][\s\S]*?^transcript:\s*(.+)$/m);
          if (voiceMatch?.[1]) {
            const raw = voiceMatch[1].trim();
            hydrated.push({ kind: "heard", time: ts, raw, corrected: raw, decision: "voice" });
          }
        } else {
          for (const tag of body.matchAll(/<(?:say|reply|clarify)(?:\s[^>]*)?>([\s\S]*?)<\/(?:say|reply|clarify)>/gi)) {
            const text = tag[1]?.trim();
            if (text) hydrated.push({ kind: "say", time: ts, text });
          }
        }
      }
      if (hydrated.length > 0) this.registry.setFeed(sessionID, hydrated);
      return this.registry.feed(sessionID);
    } catch {
      return [];
    }
  }

  private async startStreamer(s: Session) {
    if (!s.streamer) {
      s.streamer = new StreamerSession(
        s.id,
        s.directory,
        s.title,
        this.client,
        this.registry,
        {
          agent: this.cfg.streamer.agent,
          model: this.cfg.streamer.model,
          models: this.cfg.streamer.models,
          mainModel: s.model,
          summarizeEveryPrompts: this.cfg.streamer.summarizeEveryPrompts,
        },
        this.log,
        {
          onStreamerID: (id) => {
            if (s.streamerID && s.streamerID !== id) this.streamerIDs.delete(s.streamerID);
            s.streamerID = id;
            this.streamerIDs.set(id, s.id);
          },
        },
      );
    } else {
      s.streamer.setMainModel(s.model);
    }
    try {
      const lexicon = await this.lexiconFor(s.directory);
      this.out.toSession(s.id, { type: "lexicon", sessionID: s.id, phrases: topPhrases(lexicon, this.registry.aliases(), this.cfg.lexicon.phraseTerms) });
      await s.streamer.syncMainModel(s.model);
      await s.streamer.seed(this.contextBlock(s, lexicon));
    } catch (e) {
      this.log.error("streamer start failed", { sessionID: s.id, error: e instanceof Error ? e.message : String(e) });
    }
  }

  async agentCatalog(): Promise<Array<{ id: string; name?: string }>> {
    await this.ensureAgentDescriptions();
    return this.agentCatalogCache;
  }

  private async ensureAgentDescriptions(directory?: string) {
    if (this.agentsLoaded) return;
    try {
      const agents = await this.client.listAgents(directory);
      // A transient empty/v1 response must not permanently latch an empty catalog.
      if (!agents.length) return;
      this.agentsLoaded = true;
      this.agentCatalogCache = agents.map((a) => ({ id: a.id, name: a.name }));
      for (const a of agents) {
        if (a.description) {
          if (a.id) this.agentDescriptions.set(a.id.toLowerCase(), a.description);
          if (a.name) this.agentDescriptions.set(a.name.toLowerCase(), a.description);
        }
      }
    } catch {
      this.agentsLoaded = false;
    }
  }

  private contextBlock(s: Session, lexicon: Lexicon | undefined): string {
    const activeAgent = s.agent || this.cfg.defaultAgent;
    const lines = ["[CONTEXT]", `date: ${new Date().toISOString().slice(0, 16).replace("T", " ")}`, `session: ${s.title || s.id}`, `directory: ${s.directory}`];
    lines.push(`main agent you embody: ${activeAgent}`);
    const roleDesc = this.agentDescriptions.get(activeAgent.toLowerCase());
    if (roleDesc) lines.push(`agent role: ${excerpt(roleDesc, 260)}`);
    if (s.model?.providerID) lines.push(`active model: ${s.model.providerID}/${s.model.modelID}`);
    lines.push(`session is ${s.status}`);
    lines.push(`delegation: ${s.prefs.noDelegate ? DELEGATION_DISABLED : "enabled"}`);
    if (s.userPrompt) lines.push(`latest prompt from user: ${excerpt(s.userPrompt, 400)}`);
    if (s.lastAnswer) lines.push(`latest answer (summary):\n${s.lastAnswer.slice(0, 1400)}`);
    if (s.recentFindings.length) lines.push(`recent tool findings:\n${s.recentFindings.slice(-2).join("\n").slice(0, 800)}`);
    if (s.ledger.turnActions.length) lines.push(s.ledger.renderTurnActions());
    lines.push(`answer reading mode: ${s.prefs.digest ? "digest" : "full"}`);
    lines.push(`languages: ${this.cfg.speech.languages.join(", ")} (default ${this.cfg.speech.default}); user last spoke ${s.lang}`);
    lines.push(renderLexiconContext(lexicon, this.registry.aliases(), Math.min(80, this.cfg.lexicon.contextTerms)));
    const contract = loadStreamerContract();
    if (contract) lines.push(`[CONTRACT]\n${contract}`);
    return lines.join("\n");
  }

  // ---- lexicon -------------------------------------------------------------

  async lexiconFor(directory: string): Promise<Lexicon | undefined> {
    if (!directory) return undefined;
    const cached = this.lexicons.get(directory);
    if (cached) return cached;
    let building = this.lexiconBuilding.get(directory);
    if (!building) {
      building = buildLexicon(directory, { maxFiles: this.cfg.lexicon.maxFiles, maxTerms: this.cfg.lexicon.maxTerms })
        .then((lex) => {
          this.lexicons.set(directory, lex);
          this.log.info("lexicon built", { directory, terms: lex.terms.size, files: lex.fileCount });
          return lex;
        })
        .finally(() => this.lexiconBuilding.delete(directory));
      this.lexiconBuilding.set(directory, building);
    }
    try {
      return await building;
    } catch (e) {
      this.log.warn("lexicon build failed", { directory, error: e instanceof Error ? e.message : String(e) });
      return undefined;
    }
  }

  scheduleLexiconRefresh(directory: string) {
    if (!directory || !this.lexicons.has(directory)) return;
    const existing = this.lexiconRefresh.get(directory);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.lexiconRefresh.delete(directory);
      this.lexicons.delete(directory);
      void this.lexiconFor(directory).then((lex) => {
        for (const s of this.sessions.values()) {
          if (s.live && s.directory === directory) {
            this.out.toSession(s.id, { type: "lexicon", sessionID: s.id, phrases: topPhrases(lex, this.registry.aliases(), this.cfg.lexicon.phraseTerms) });
          }
        }
      });
    }, this.cfg.lexicon.refreshDebounceMs);
    t.unref?.();
    this.lexiconRefresh.set(directory, t);
  }

  phrasesFor(sessionID: string): string[] {
    const s = this.sessions.get(sessionID);
    const lex = s ? this.lexicons.get(s.directory) : undefined;
    return topPhrases(lex, this.registry.aliases(), this.cfg.lexicon.phraseTerms);
  }

  // ---- event ingestion -----------------------------------------------------

  handle(envelope: GlobalEnvelope) {
    const { directory, payload } = envelope;
    const type = payload.type;
    const props = (payload.properties ?? {}) as Record<string, unknown>;
    if (this.cfg.opencode.directories.length && directory && !this.cfg.opencode.directories.includes(directory)) return;
    try {
      switch (type) {
        case "session.created":
        case "session.updated": {
          const info = props.info as SessionInfo | undefined;
          if (!info) return;
          if (this.isStreamer(info.id)) return;
          const s = this.ensureSession(info.id, info.directory || directory);
          this.applySessionInfo(s, info);
          // A cockpit armed live on the new-session page just got a real
          // session from the UI. Adopt it (never create a second one) and move
          // the cockpit onto it. Guards: no subagent, not already materialised
          // by a voice turn, and live was explicitly armed for this directory.
          if (type === "session.created" && !info.parentID && !s.liveRequested && s.directory && this.pendingLive.has(s.directory)) {
            this.pendingLive.delete(s.directory);
            this.adoptVirtualStreamer(info.id, s.directory);
            s.live = true;
            s.liveRequested = true;
            this.out.rebind(
              "",
              info.id,
              { type: "navigate", sessionID: info.id, directory: s.directory, url: sessionUrl(s.directory, info.id) },
              s.directory,
            );
            void this.startStreamer(s);
            this.setPhase(s, s.status === "busy" ? "thinking" : "listening");
            this.log.info("adopted new session for armed live", { sessionID: info.id, directory: s.directory });
          }
          return;
        }
        case "session.deleted": {
          const info = props.info as SessionInfo | undefined;
          if (info) this.dropSession(info.id);
          return;
        }
        case "session.status": {
          const sessionID = props.sessionID as string;
          const status = props.status as SessionStatus;
          if (this.isStreamer(sessionID)) return;
          const s = this.ensureSession(sessionID, directory);
          this.onStatus(s, status);
          return;
        }
        case "session.idle": {
          const sessionID = props.sessionID as string;
          if (this.isStreamer(sessionID)) return;
          const s = this.ensureSession(sessionID, directory);
          this.onStatus(s, { type: "idle" });
          return;
        }
        case "session.error": {
          const sessionID = props.sessionID as string | undefined;
          if (!sessionID || this.isStreamer(sessionID)) return;
          const s = this.ensureSession(sessionID, directory);
          this.onError(s, props.error as { name?: string; data?: unknown } | undefined);
          return;
        }
        case "session.compacted": {
          const sessionID = props.sessionID as string;
          if (this.isStreamer(sessionID)) return;
          const s = this.sessions.get(sessionID);
          if (s && this.root(s).live) {
            const r = this.root(s);
            void this.askSystem(r, "session_compacted");
            void this.reseed(r);
          }
          return;
        }
        case "message.updated": {
          const info = props.info as MessageInfo | undefined;
          if (!info) return;
          if (this.isStreamer(info.sessionID)) return;
          const s = this.ensureSession(info.sessionID, directory);
          if (info.role === "user") {
            s.userMessages.add(info.id);
          } else {
            if (info.agent) s.agent = info.agent;
            if (info.model?.providerID) {
              s.model = info.model;
              s.streamer?.setMainModel(s.model);
            }
            const r = this.root(s);
            if (s === r && info.time.completed && r.answer?.messageID === info.id) {
              const full = r.answer.fullText.trim();
              if (full) {
                r.lastAnswer = full;
                r.ledger.onChatNote(full);
              }
              if (r.status === "idle") {
                this.finishAnswer(r);
              } else {
                this.scheduleBoundaryAnswerFinish(r, info.id);
              }
            }
          }
          return;
        }
        case "message.part.updated": {
          const part = props.part as Part | undefined;
          if (!part) return;
          if (this.isStreamer(part.sessionID)) {
            this.onStreamerPart(part);
            return;
          }
          const s = this.ensureSession(part.sessionID, directory);
          this.onPart(s, part);
          return;
        }
        case "message.part.delta": {
          const sessionID = props.sessionID as string;
          const delta = props.delta as string;
          const partID = props.partID as string;
          const messageID = props.messageID as string;
          if (props.field !== "text" || !delta) return;
          if (this.isStreamer(sessionID)) {
            this.onStreamerDelta(sessionID, delta);
            return;
          }
          const s = this.sessions.get(sessionID);
          if (!s) return;
          this.onTextDelta(s, messageID, partID, delta);
          return;
        }
        case "permission.asked":
        case "permission.updated": {
          const req = props as unknown as PermissionRequest;
          if (!req.sessionID || this.isStreamer(req.sessionID)) return;
          const s = this.ensureSession(req.sessionID, directory);
          this.onPermission(s, req);
          return;
        }
        case "permission.replied": {
          const sessionID = props.sessionID as string;
          const s = this.sessions.get(sessionID);
          if (s) {
            s.lastPermissionRepliedAt = Date.now();
            if (s.pending?.kind === "permission" && s.pending.req.id === props.requestID) this.clearPending(s);
          }
          return;
        }
        case "question.asked": {
          const req = props as unknown as QuestionRequest;
          if (!req.sessionID || this.isStreamer(req.sessionID)) return;
          const s = this.ensureSession(req.sessionID, directory);
          this.onQuestion(s, req);
          return;
        }
        case "question.replied":
        case "question.rejected": {
          const sessionID = props.sessionID as string;
          const s = this.sessions.get(sessionID);
          if (s) {
            s.lastQuestionRepliedAt = Date.now();
            if (s.pending?.kind === "question" && s.pending.req.id === props.requestID) this.clearPending(s);
          }
          return;
        }
        case "todo.updated": {
          const sessionID = props.sessionID as string;
          const s = this.sessions.get(sessionID);
          const todos = props.todos as Array<{ content: string; status: string }> | undefined;
          if (s && todos) {
            s.todo = todos.map((t) => `${t.status === "completed" ? "✓" : t.status === "in_progress" ? "▶" : "·"} ${t.content}`).join(" | ");
          }
          return;
        }
        case "file.edited":
        case "vcs.branch.updated": {
          if (directory) this.scheduleLexiconRefresh(directory);
          return;
        }
        default:
          return;
      }
    } catch (e) {
      this.log.error("event handling failed", { type, error: e instanceof Error ? e.stack ?? e.message : String(e) });
    }
  }

  private applySessionInfo(s: Session, info: SessionInfo & { model?: { providerID: string; id?: string; modelID?: string } }) {
    const prevAgent = s.agent;
    const prevModelKey = s.model?.providerID ? `${s.model.providerID}/${s.model.modelID}` : "";
    const prevDir = s.directory;
    s.title = info.title || s.title;
    s.parentID = info.parentID ?? s.parentID;
    if (info.agent) s.agent = info.agent;
    if (info.model?.providerID) {
      s.model = { providerID: info.model.providerID, modelID: info.model.modelID ?? info.model.id ?? "" };
    }
    const r = this.root(s);
    if (s === r) {
      const nextModelKey = s.model?.providerID ? `${s.model.providerID}/${s.model.modelID}` : "";
      s.ledger.setMeta({
        agent: s.agent,
        modelKey: nextModelKey || undefined,
        directory: info.directory || s.directory,
      });
      if (nextModelKey && nextModelKey !== prevModelKey) {
        void s.streamer?.syncMainModel(s.model);
      }
      if (s.agent && s.agent !== prevAgent) {
        this.log.info("main agent changed", { sessionID: s.id, from: prevAgent || "(default)", to: s.agent });
        if (s.live && s.streamer) {
          void this.ensureAgentDescriptions(s.directory).then(() => this.reseed(s));
        }
      }
      if (info.directory && info.directory !== prevDir) {
        void this.moveSessionDirectory(s, info.directory);
      }
    } else if (s.parentID) {
      r.ledger.onSubagentInfo(s.id, { agent: s.agent, title: s.title, status: s.status });
    }
    s.streamer?.setTitle(s.title);
  }

  private async moveSessionDirectory(s: Session, nextDir: string) {
    if (!nextDir || nextDir === s.directory) return;
    const prevDir = s.directory;
    s.directory = nextDir;
    s.ledger.setMeta({ directory: nextDir });
    this.out.updateDirectory?.(s.id, nextDir);
    this.log.info("session directory moved", { sessionID: s.id, from: prevDir, to: nextDir });
    await s.streamer?.moveDirectory(nextDir);
    const lexicon = await this.lexiconFor(nextDir);
    if (s.live) {
      this.out.toSession(s.id, { type: "lexicon", sessionID: s.id, phrases: topPhrases(lexicon, this.registry.aliases(), this.cfg.lexicon.phraseTerms) });
      this.out.toSession(s.id, { type: "navigate", sessionID: s.id, directory: nextDir, url: sessionUrl(nextDir, s.id) });
      await this.reseed(s);
    }
  }

  private recordFinding(s: Session, tool: string, output: string) {
    const clean = output.replace(/\s+/g, " ").trim();
    if (!clean) return;
    s.recentFindings.push(`- ${tool}: ${excerpt(clean, 700)}`);
    if (s.recentFindings.length > 4) s.recentFindings.shift();
  }

  private dropSession(id: string) {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.answerFinishTimer) clearTimeout(s.answerFinishTimer);
    s.answerFinishTimer = undefined;
    this.stopProgressTimer(s);
    if (s.parentID) {
      const r = this.root(s);
      if (r !== s) r.ledger.onSubagentRemoved(s.id);
    }
    s.beats.dispose();
    s.streamer?.dispose();
    this.clearPending(s);
    this.clearInject(s);
    if (s.streamerID) this.streamerIDs.delete(s.streamerID);
    this.sessions.delete(id);
  }

  // ---- phases --------------------------------------------------------------

  private setPhase(s: Session, phase: LiveState) {
    if (s.phase === phase) return;
    s.phase = phase;
    if (s.live) {
      this.out.toSession(s.id, {
        type: "state",
        sessionID: s.id,
        state: phase,
        blocked: s.pending ? { kind: s.pending.kind, summary: this.pendingSummary(s.pending) } : undefined,
      });
    }
  }

  private onStatus(s: Session, status: SessionStatus) {
    const prev = s.status;
    s.status = status.type;
    const r = this.root(s);
    r.ledger.onStatus(s.id, s === r, status);
    if (s !== r) r.ledger.onSubagentInfo(s.id, { agent: s.agent, title: s.title, status: status.type });
    if (status.type === "retry") {
      if (r.live && !r.retryAnnounced) {
        r.retryAnnounced = true;
        void this.askBlocked(r, `[BLOCKED]\nkind: retry\nattempt: ${status.attempt}\ndetail: ${excerpt(status.message ?? "provider not answering", 200)}`);
      }
      return;
    }
    if (status.type === "busy") {
      r.retryAnnounced = false;
      if (s === r && r.live) this.syncProgressTimer(r);
      if (r.live && r.phase !== "speaking" && r.phase !== "waiting_user") this.setPhase(r, "thinking");
      return;
    }
    // idle
    if (s === r) {
      this.stopProgressTimer(r);
      s.beats.flush("phase");
      if (s.answer) this.finishAnswer(s);
      if (r.live && !r.pending) this.setPhase(r, "listening");
      if (prev !== "idle") r.retryAnnounced = false;
    } else {
      // A child finished: its parent's window may be waiting on the clock.
      r.beats.flush("phase");
    }
  }

  private onError(s: Session, error: { name?: string; data?: unknown } | undefined) {
    const r = this.root(s);
    if (!r.live) return;
    const name = error?.name ?? "";
    if (name === "MessageAbortedError") return; // our own interrupt or the user's
    const detail = typeof (error?.data as { message?: unknown })?.message === "string" ? (error!.data as { message: string }).message : JSON.stringify(error?.data ?? {});
    void this.askBlocked(r, `[BLOCKED]\nkind: error\nname: ${name || "unknown"}\ndetail: ${excerpt(detail, 300)}`);
    this.setPhase(r, "listening");
  }

  // ---- parts ---------------------------------------------------------------

  private onPart(s: Session, part: Part) {
    s.partTypes.set(part.id, part.type);
    if (isToolPart(part)) {
      const r = this.root(s);
      const via = s !== r ? s.agent ?? "sous-agent" : undefined;
      r.ledger.onTool(part as ToolPart, s.id, via);
      if (part.state.status === "completed" && part.state.output) {
        this.recordFinding(r, part.tool, part.state.output);
      }
      if (!r.live) return;
      if (part.state.status === "running" && s === r && r.answer) {
        if (r.answerFinishTimer) {
          clearTimeout(r.answerFinishTimer);
          r.answerFinishTimer = undefined;
        }
        const preToolNote = r.answer.fullText.trim();
        if (r.answer.suppressed && preToolNote.length >= 30) {
          const added = r.ledger.onChatNote(preToolNote);
          r.answer = undefined;
          if (added && preToolNote.length >= 40 && !r.pending) {
            void this.askProgress(r, "chat_note", preToolNote);
          }
        }
      }
      r.beats.add(part as ToolPart, via);
      r.lastBeatAt = Date.now();
      if (r.phase === "listening") this.setPhase(r, "thinking");
      return;
    }
    if (isTextPart(part)) {
      if (s.userMessages.has(part.messageID)) {
        if (part.text && !(part as { synthetic?: boolean }).synthetic) this.onUserText(s, part.text);
        return;
      }
      if ((part as { synthetic?: boolean }).synthetic || (part as { ignored?: boolean }).ignored) return;
      const r = this.root(s);
      if (s !== r) {
        r.ledger.onSubagentText(s.id, part.text);
        return;
      }
      if (!r.live) return;
      if (r.finishedAnswers.has(part.messageID)) return;
      // Reconcile: feed whatever we have not fed yet (covers missed deltas).
      const stream = this.answerFor(r, part.messageID);
      const fed = stream.fed.get(part.id) ?? 0;
      if (part.text.length > fed) {
        this.feedAnswer(r, stream, part.id, part.text.slice(fed));
      }
    }
  }

  private onTextDelta(s: Session, messageID: string, partID: string, delta: string) {
    if (s.userMessages.has(messageID)) return;
    const type = s.partTypes.get(partID);
    if (type !== "text") return; // reasoning or unknown: never spoken
    const r = this.root(s);
    if (s !== r || !r.live) return;
    if (r.finishedAnswers.has(messageID)) return;
    const stream = this.answerFor(r, messageID);
    this.feedAnswer(r, stream, partID, delta);
  }

  private answerFor(s: Session, messageID: string): AnswerStream {
    if (s.answer && s.answer.messageID === messageID) return s.answer;
    if (s.answer) {
      if (s.status === "busy") {
        // Same turn continuing after a tool call: replace pre-tool chatter with the new answer block.
        if (s.answer.spokenSentences > 0) {
          this.out.toSession(s.id, { type: "cancel", sessionID: s.id, streamId: s.answer.streamId });
        }
      } else {
        this.finishAnswer(s);
      }
    }
    s.beats.flush("phase");
    s.answer = {
      messageID,
      streamId: `ans_${messageID}_${Date.now().toString(36)}`,
      seq: 0,
      splitter: new SentenceSplitter({ codeNotice: this.cfg.answer.codeNotice, tableNotice: this.cfg.answer.tableNotice }),
      fed: new Map(),
      fullText: "",
      startedAt: Date.now(),
      spokenSentences: 0,
      suppressed: s.prefs.digest,
    };
    s.activeAnswerStreamId = s.answer.streamId;
    return s.answer;
  }

  private feedAnswer(s: Session, stream: AnswerStream, partID: string, delta: string) {
    if (s.answerFinishTimer) {
      clearTimeout(s.answerFinishTimer);
      s.answerFinishTimer = undefined;
    }
    stream.fed.set(partID, (stream.fed.get(partID) ?? 0) + delta.length);
    stream.fullText += delta;
    const trimmed = stream.fullText.trim();
    if (trimmed) s.lastAnswer = trimmed;
    if (stream.suppressed) return;
    for (const sentence of stream.splitter.feed(delta)) this.emitAnswerSentence(s, stream, sentence, false);
  }

  private emitAnswerSentence(s: Session, stream: AnswerStream, sentence: string, end: boolean) {
    stream.spokenSentences += 1;
    this.enqueueSpeech(s, "answer", sentence, 0, { streamId: stream.streamId, streamSeq: stream.seq++, streamEnd: end });
  }

  private scheduleBoundaryAnswerFinish(s: Session, messageID: string) {
    if (s.answerFinishTimer) clearTimeout(s.answerFinishTimer);
    s.answerFinishTimer = setTimeout(() => {
      s.answerFinishTimer = undefined;
      if (s.answer?.messageID === messageID && !s.ledger.runningTools.size) {
        this.finishAnswer(s);
      }
    }, 220);
    s.answerFinishTimer.unref?.();
  }

  private finishAnswer(s: Session) {
    if (s.answerFinishTimer) {
      clearTimeout(s.answerFinishTimer);
      s.answerFinishTimer = undefined;
    }
    const stream = s.answer;
    if (!stream) return;
    s.answer = undefined;
    s.finishedAnswers.add(stream.messageID);
    if (s.finishedAnswers.size > 60) {
      s.finishedAnswers.delete(s.finishedAnswers.values().next().value as string);
    }
    const full = stream.fullText.trim();
    if (full) s.lastAnswer = full;
    if (!stream.suppressed) {
      const rest = stream.splitter.flush();
      rest.forEach((sentence, i) => this.emitAnswerSentence(s, stream, sentence, i === rest.length - 1));
      if (rest.length === 0 && stream.spokenSentences > 0) {
        this.out.toSession(s.id, { type: "cancel", sessionID: s.id, streamId: `${stream.streamId}#end` });
      }
      const mostlyCode = full.length >= this.cfg.answer.minAnswerCharsForDigest && codeRatio(full) >= this.cfg.answer.codeRatioForDigest;
      if (mostlyCode && stream.splitter.stats.spokenChars < 120) void this.askDigest(s, full);
      return;
    }
    if (full.length > 0) void this.askDigest(s, full);
  }

  private async askDigest(s: Session, full: string) {
    if (!s.streamer) return;
    const prompt = `[ANSWER]\nmode: digest\nprompt: ${excerpt(s.userPrompt, 300)}\nanswer:\n${full.slice(0, 6000)}`;
    const res = await this.askStreamer(s, "digest", prompt, this.cfg.streamer.voiceTimeoutMs, "reply");
    if (!res) return;
    this.applyDecisions(s, res.decisions, { spoke: res.spoke, source: "digest" });
  }

  private onUserText(s: Session, text: string) {
    const r = this.root(s);
    if (s !== r) return;
    const trimmed = text.trim();
    if (!trimmed || trimmed === s.userPrompt) return;
    s.userPrompt = trimmed;
    s.userPromptAt = Date.now();
    s.ledger.setTask(trimmed, s.userPromptAt);
    s.ledger.setTurnStart(s.userPromptAt);
    s.beats.flush("phase");
    if (s.answer) this.finishAnswer(s);
    s.clarify = undefined;
    if (!s.live || !s.streamer) return;
    const injected = s.injectedTexts.includes(trimmed);
    if (injected) return; // the streamer authored it
    void s.streamer.seed(`[TYPED]\n${excerpt(trimmed, 1200)}`).catch(() => undefined);
  }

  // ---- beats & live progress -----------------------------------------------

  private onBeat(beat: Beat) {
    void this.handleBeat(beat);
  }

  private async handleBeat(beat: Beat) {
    const s = this.sessions.get(beat.sessionID);
    if (!s || !s.live || !s.streamer) return;
    if (s.pending) return; // the user is being asked something; activity can wait
    const triagePrompt = renderBeat(beat, {
      userPrompt: s.userPrompt,
      sessionTitle: s.title,
      todo: s.todo,
      elapsedSinceStartMs: s.userPromptAt ? Date.now() - s.userPromptAt : undefined,
    });
    if (this.decision?.isReady && beat.tools.length <= 2) {
      const worthSpeaking = await this.decision.triageBeat(triagePrompt);
      if (!worthSpeaking || !s.live || s.pending) return;
    }
    const expiresAt = Date.now() + this.cfg.beats.ttlMs;
    const promptBuilder = () => {
      const base = renderBeat(beat, {
        userPrompt: s.userPrompt,
        sessionTitle: s.title,
        todo: s.todo,
        elapsedSinceStartMs: s.userPromptAt ? Date.now() - s.userPromptAt : undefined,
      });
      const liveState = s.ledger.renderLiveState({
        screenText: s.lastAnswer,
        todo: s.todo,
        pendingSummary: s.pending ? this.pendingSummary(s.pending) : undefined,
        screenLimit: 800,
      });
      return `${base}\n\n${liveState}`;
    };
    const res = await this.askStreamer(s, "beat", promptBuilder, this.cfg.streamer.beatTimeoutMs, "beat", expiresAt);
    if (!res) return;
    this.applyDecisions(s, res.decisions, { spoke: res.spoke, source: "beat", expiresAt });
  }

  private syncProgressTimer(s: Session) {
    const intervalMs = this.cfg.beats.progressIntervalMs;
    if (!intervalMs || intervalMs <= 0 || s.progressTimer) return;
    s.progressTimer = setInterval(() => {
      if (!s.live || s.status !== "busy") {
        this.stopProgressTimer(s);
        return;
      }
      if (s.pending || s.inflightSpeech || s.streamer?.busy) return;
      const now = Date.now();
      const refAt = Math.max(s.ledger.lastSpokenAt, s.ledger.busySince);
      if (!refAt || now - refAt < intervalMs) return;
      if (!s.ledger.hasActiveWork()) return;
      s.ledger.markSpoken(now);
      void this.askProgress(s, "periodic_checkin");
    }, Math.max(2000, Math.min(4000, Math.floor(intervalMs / 3))));
    s.progressTimer.unref?.();
  }

  private stopProgressTimer(s: Session) {
    if (s.progressTimer) clearInterval(s.progressTimer);
    s.progressTimer = undefined;
  }

  private async askProgress(s: Session, trigger: "periodic_checkin" | "chat_note", note?: string) {
    if (!s.live || !s.streamer || s.pending) return;
    const expiresAt = Date.now() + this.cfg.beats.ttlMs;
    const promptBuilder = () => {
      const lines = ["[PROGRESS]", `trigger: ${trigger}`];
      if (note) lines.push(`note: ${excerpt(note, 600)}`);
      lines.push(
        s.ledger.renderLiveState({
          screenText: s.lastAnswer,
          todo: s.todo,
          pendingSummary: s.pending ? this.pendingSummary(s.pending) : undefined,
          screenLimit: 900,
        }),
      );
      return lines.join("\n");
    };
    const res = await this.askStreamer(s, "beat", promptBuilder, this.cfg.streamer.beatTimeoutMs, "beat", expiresAt);
    if (!res) return;
    this.applyDecisions(s, res.decisions, { spoke: res.spoke, source: "beat", expiresAt });
  }

  // ---- blocked -------------------------------------------------------------

  private onPermission(s: Session, req: PermissionRequest) {
    const r = this.root(s);
    if (r.pending?.kind === "permission" && r.pending.req.id === req.id) return;
    this.clearPending(r);
    r.pending = { kind: "permission", req, repeats: 0, askedAt: Date.now() };
    if (!r.live) return;
    r.beats.flush("phase");
    this.setPhase(r, "waiting_user");
    const meta = excerpt(JSON.stringify(req.metadata ?? {}), 400);
    const via = s !== r ? `\nvia: ${s.agent ?? "sous-agent"}` : "";
    void this.askBlocked(r, `[BLOCKED]\nkind: permission\npermission: ${req.permission}\npatterns: ${req.patterns.join(", ")}\ndetail: ${meta}${via}\nanswers: once | always | reject`);
    this.scheduleRepeat(r);
  }

  private onQuestion(s: Session, req: QuestionRequest) {
    const r = this.root(s);
    if (r.pending?.kind === "question" && r.pending.req.id === req.id) return;
    this.clearPending(r);
    r.pending = { kind: "question", req, repeats: 0, askedAt: Date.now() };
    if (!r.live) return;
    r.beats.flush("phase");
    this.setPhase(r, "waiting_user");
    const qs = req.questions
      .map((q, i) => `${i + 1}. ${q.question}\n   options: ${q.options.map((o) => `"${o.label}" (${excerpt(o.description, 80)})`).join(" | ")}${q.multiple ? " (multiple allowed)" : ""}${q.custom === false ? "" : " (free answer allowed)"}`)
      .join("\n");
    void this.askBlocked(r, `[BLOCKED]\nkind: question\n${qs}`);
    this.scheduleRepeat(r);
  }

  private scheduleRepeat(s: Session) {
    const p = s.pending;
    if (!p || !this.cfg.streamer.blockedRepeatMs) return;
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      if (s.pending !== p || !s.live) return;
      if (p.repeats >= this.cfg.streamer.blockedRepeatMax) return;
      p.repeats += 1;
      const text = s.lastSpoken && s.phase === "waiting_user" ? s.lastSpoken : this.pendingSummary(p);
      this.enqueueSpeech(s, "blocked", text, 0);
      this.scheduleRepeat(s);
    }, this.cfg.streamer.blockedRepeatMs);
    p.timer.unref?.();
  }

  private clearPending(s: Session) {
    if (s.pending?.timer) clearTimeout(s.pending.timer);
    const had = Boolean(s.pending);
    s.pending = undefined;
    if (had && s.live) this.setPhase(s, s.status === "busy" ? "thinking" : "listening");
  }

  private pendingSummary(p: Pending): string {
    if (p.kind === "permission") return `Permission ${p.req.permission}: ${p.req.patterns.join(", ")}`;
    return p.req.questions.map((q) => q.question).join(" ");
  }

  private async askBlocked(s: Session, prompt: string) {
    if (!s.streamer) return;
    const res = await this.askStreamer(s, "blocked", prompt, this.cfg.streamer.voiceTimeoutMs, "blocked");
    if (!res) {
      this.out.toSession(s.id, { type: "error", message: this.pendingSummary(s.pending!) || "blocked" });
      return;
    }
    this.applyDecisions(s, res.decisions, { spoke: res.spoke, source: "blocked" });
  }

  /** Ask the streamer LLM to phrase a brief system notice dynamically in the user's current language. */
  private async askSystem(s: Session, event: string, detail?: string) {
    if (!s.streamer || !s.live) return;
    const prompt = `[SYSTEM]\nevent: ${event}\nlanguage: ${s.lang}${detail ? `\ndetail: ${excerpt(detail, 200)}` : ""}`;
    const res = await this.askStreamer(s, "digest", prompt, this.cfg.streamer.beatTimeoutMs, "system");
    if (!res) return;
    this.applyDecisions(s, res.decisions, { spoke: res.spoke, source: "digest" });
  }

  // ---- streamer plumbing ---------------------------------------------------

  private async askStreamer(
    s: Session,
    kind: "beat" | "voice" | "blocked" | "digest",
    prompt: string | (() => string),
    timeoutMs: number,
    speechKind: SpeechKind,
    expiresAt = 0,
  ): Promise<{ decisions: Decision[]; spoke: boolean; superseded?: boolean } | undefined> {
    if (!s.streamer) return undefined;
    const streamId = `str_${randomUUID().slice(0, 8)}`;
    const speech = { reader: new IncrementalSpeechReader(), splitter: new SentenceSplitter({ locale: s.lang }), streamId, seq: 0, kind: speechKind, spoke: false };
    const result = await s.streamer.ask(kind, prompt, timeoutMs, () => {
      s.inflightSpeech = speech;
    });
    if (s.inflightSpeech === speech) s.inflightSpeech = undefined;
    if (!result || result.aborted) {
      // A superseded voice is replaced by a newer one: the cockpit accelerates
      // the old utterance to a clean finish, so cutting it here would reintroduce
      // the very audio gap the handoff exists to avoid.
      if (speech.spoke && !result?.superseded) this.out.toSession(s.id, { type: "cancel", sessionID: s.id, streamId });
      if (result?.superseded) return { decisions: [{ kind: "quiet" }], spoke: false, superseded: true };
      if (result?.timedOut) this.log.warn("streamer timed out", { kind, sessionID: s.id });
      return undefined;
    }
    // Flush any speakable tail the incremental reader still holds.
    const tail = speech.reader.finish();
    const sentences = [...speech.splitter.feed(tail), ...speech.splitter.flush()];
    for (const sentence of sentences) this.emitInflight(s, speech, sentence, expiresAt);
    const untagged = kind === "beat" ? "quiet" : "say";
    const decisions = parseStreamerOutput(result.text, { untagged });
    this.log.debug("streamer decided", {
      kind,
      sessionID: s.id,
      decisions: decisions.map((d) => d.kind).join(","),
      spoke: speech.spoke,
      raw: result.text.slice(0, 240),
    });
    return { decisions, spoke: speech.spoke };
  }

  private onStreamerPart(part: Part) {
    // Streamer text parts arrive complete when the server does not stream deltas.
    const mainID = this.streamerIDs.get(part.sessionID);
    const s = mainID ? this.sessions.get(mainID) : undefined;
    if (!s?.inflightSpeech || !isTextPart(part)) return;
    const speech = s.inflightSpeech;
    const seen = (speech as { seenChars?: number }).seenChars ?? 0;
    if (part.text.length > seen) {
      (speech as { seenChars?: number }).seenChars = part.text.length;
      const chunk = speech.reader.feed(part.text.slice(seen));
      for (const sentence of speech.splitter.feed(chunk)) this.emitInflight(s, speech, sentence, 0);
    }
  }

  private onStreamerDelta(streamerID: string, delta: string) {
    const mainID = this.streamerIDs.get(streamerID);
    const s = mainID ? this.sessions.get(mainID) : undefined;
    if (!s?.inflightSpeech) return;
    const speech = s.inflightSpeech;
    (speech as { seenChars?: number }).seenChars = ((speech as { seenChars?: number }).seenChars ?? 0) + delta.length;
    const chunk = speech.reader.feed(delta);
    if (!chunk) return;
    for (const sentence of speech.splitter.feed(chunk)) this.emitInflight(s, speech, sentence, 0);
  }

  private emitInflight(s: Session, speech: NonNullable<Session["inflightSpeech"]>, sentence: string, expiresAt: number) {
    if (this.enqueueSpeech(s, speech.kind, sentence, expiresAt, { streamId: speech.streamId, streamSeq: speech.seq++ })) {
      speech.spoke = true;
    }
  }

  private applyDecisions(s: Session, decisions: Decision[], ctx: { spoke: boolean; source: "beat" | "voice" | "blocked" | "digest"; expiresAt?: number; transcript?: string; bargeIn?: boolean; virgin?: boolean }) {
    // The label shown to the user names the action taken, so an acknowledgement
    // spoken alongside an injection never hides the injection itself.
    let decisionLabel = "quiet";
    let labelRank = 0;
    const label = (text: string, rank: number) => {
      if (rank >= labelRank) {
        labelRank = rank;
        decisionLabel = text;
      }
    };
    for (const d of decisions) {
      switch (d.kind) {
        case "quiet":
          break;
        case "say":
        case "reply":
        case "clarify": {
          label(d.kind, d.kind === "clarify" ? 2 : 1);
          if (!ctx.spoke) {
            const speechKind: SpeechKind = d.kind === "say" && ctx.source === "beat" ? "beat" : ctx.source === "blocked" ? "blocked" : "reply";
            const splitter = new SentenceSplitter({
              locale: s.lang,
              codeNotice: this.cfg.answer.codeNotice,
              tableNotice: this.cfg.answer.tableNotice,
              maxChars: MAX_UTTERANCE_CHARS,
            });
            const parts = [...splitter.feed(d.text), ...splitter.flush()];
            const streamId = parts.length > 1 ? `dec_${randomUUID().slice(0, 8)}` : undefined;
            parts.forEach((part, idx) => {
              this.enqueueSpeech(
                s,
                speechKind,
                part,
                ctx.expiresAt ?? 0,
                streamId ? { streamId, streamSeq: idx, streamEnd: idx === parts.length - 1 } : undefined,
              );
            });
          }
          if (d.kind === "clarify") {
            s.clarify = { question: d.text, transcript: ctx.transcript ?? "", at: Date.now() };
            this.setPhase(s, "waiting_user");
          }
          break;
        }
        case "inject":
          if (s.prefs.noDelegate) {
            this.log.info("inject blocked by context-only mode", { sessionID: s.id, mode: d.mode });
            label("inject:blocked(context_only)", 3);
            break;
          }
          if (ctx.source !== "voice") {
            this.log.warn("ignoring inject from non-voice source", { source: ctx.source, sessionID: s.id });
            break;
          }
          if (ctx.virgin) {
            // The decision layer committed to an action and no session id exists
            // yet. Hand the DECIDED text to the cockpit, which pastes it into
            // Rune's real composer and clicks the native Send button; the web
            // app — not the daemon — owns session creation.
            label("inject:composer", 3);
            this.log.info("new-session action committed by streamer", { text: d.text.slice(0, 120) });
            this.submitVirginAction(d.text);
          } else {
            label(`inject:${d.mode}`, 3);
            this.scheduleInject(s, d.text, d.mode);
          }
          break;
        case "permission":
          label(`permission:${d.answer}`, 3);
          void this.answerPermission(s, d.answer);
          break;
        case "question":
          label("question", 3);
          void this.answerQuestion(s, d.answers);
          break;
        case "control":
          label(`control:${d.action}`, 3);
          this.applyControl(s, d.action);
          break;
        case "learn":
          this.registry.learn(d.heard, d.canonical);
          this.out.toSession(s.id, { type: "lexicon", sessionID: s.id, phrases: this.phrasesFor(s.id) });
          break;
      }
    }
    if (ctx.transcript !== undefined) {
      const corrected = s.prefs.noDelegate ? undefined : (decisions.find((d) => d.kind === "inject") as Extract<Decision, { kind: "inject" }> | undefined);
      s.lastHeard = { raw: ctx.transcript, corrected: corrected?.text ?? ctx.transcript };
      this.registry.appendFeed(s.id, {
        kind: "heard",
        time: Date.now(),
        raw: ctx.transcript,
        corrected: corrected?.text ?? ctx.transcript,
        decision: decisionLabel,
      });
      this.out.toSession(s.id, { type: "heard", sessionID: s.id, raw: ctx.transcript, corrected: corrected?.text ?? ctx.transcript, decision: decisionLabel });
      const quiet = decisions.every((d) => d.kind === "quiet" || d.kind === "learn");
      if (quiet) {
        if (ctx.bargeIn) this.out.toSession(s.id, { type: "resume", sessionID: s.id });
      } else {
        // Real non-quiet turn: cancel any leftover answer/reply chunks so stale audio never resumes after this response.
        if (s.activeAnswerStreamId) {
          this.out.toSession(s.id, { type: "cancel", sessionID: s.id, streamId: s.activeAnswerStreamId });
          s.activeAnswerStreamId = undefined;
        }
        if (ctx.bargeIn) this.out.toSession(s.id, { type: "cancel", sessionID: s.id });
      }
    }
  }

  /**
   * Deliver a virgin-session committed action. In-page paste+Send works on
   * desktop and mobile, local and remote (Tailscale) browsers: the browser's
   * own web app creates the session with no orphan streamers. Optional CDP
   * (`browser.cdp`) is only an opt-in enhancement for a local Chrome profile
   * served by browser-proxy, with in-page delivery as its failure fallback.
   */
  private submitVirginAction(text: string) {
    const inPage = () => {
      this.log.info("new-session action: delegating in-page inject_composer to cockpit", { chars: text.length });
      this.out.toSession("", { type: "inject_composer", sessionID: "", text });
    };
    if (this.composer && !this.out.isMobileFor?.("")) {
      const origin = this.out.originFor?.("") ?? "";
      void this.composer.submit(text, origin).then((result) => {
        if (result.ok) {
          this.log.info("trusted composer submitted new-session action", { chars: text.length });
        } else {
          this.log.warn("trusted composer failed; falling back to in-page inject_composer", { reason: result.reason });
          inPage();
        }
      });
      return;
    }
    inPage();
  }

  // ---- speech --------------------------------------------------------------

  private enqueueSpeech(s: Session, kind: SpeechKind, text: string, expiresAt: number, stream?: { streamId: string; streamSeq: number; streamEnd?: boolean }): boolean {
    const clean = cleanSpokenText(text);
    if (!clean || !s.live) return false;
    if (s.prefs.muted && kind !== "blocked") return false;
    const utterance: Utterance = {
      id: `utt_${randomUUID().slice(0, 10)}`,
      sessionID: s.id,
      kind,
      text: clean,
      expiresAt,
      streamId: stream?.streamId,
      streamSeq: stream?.streamSeq,
      streamEnd: stream?.streamEnd,
      lang: s.lang,
    };
    if (kind !== "answer" || !stream || stream.streamSeq === 0) s.lastSpoken = clean;
    else s.lastSpoken = (s.lastSpoken ? s.lastSpoken + " " : "") + clean;
    if (kind === "reply" && stream?.streamId) s.activeReplyStreamId = stream.streamId;
    const now = Date.now();
    s.ledger.markSpoken(now);
    s.recentSpoken.push({ text: clean, at: now });
    while (s.recentSpoken.length > 12 || (s.recentSpoken.length > 0 && now - s.recentSpoken[0].at > 25000)) {
      s.recentSpoken.shift();
    }
    if (kind === "blocked" && s.status !== "idle" && s.phase !== "waiting_user") this.setPhase(s, "waiting_user");
    this.registry.appendFeed(utterance.sessionID, {
      kind: "say",
      time: Date.now(),
      text: utterance.text,
      utteranceId: utterance.id,
    });
    this.out.speak(utterance);
    this.log.debug("speak", { sessionID: s.id, kind, text: clean.slice(0, 120) });
    return true;
  }

  onSpoken(sessionID: string, utteranceId: string, completed: boolean, heardText?: string) {
    const s = this.sessions.get(sessionID);
    if (!s) return;
    if (completed && s.phase === "speaking") this.setPhase(s, s.status === "busy" ? "thinking" : s.pending ? "waiting_user" : "listening");
    if (heardText !== undefined && s.streamer && !completed) {
      void s.streamer.seed(`[HEARD]\nheard: ${excerpt(heardText, 300)}`).catch(() => undefined);
    }
  }

  onSpeakingStarted(sessionID: string) {
    const s = this.sessions.get(sessionID);
    if (s && s.phase !== "waiting_user") this.setPhase(s, "speaking");
  }

  // ---- voice ---------------------------------------------------------------

  onBargeIn(sessionID: string) {
    const s = this.sessions.get(sessionID);
    if (!s) return;
    s.streamer?.dropBeats();
    if (s.answer) {
      s.answer.suppressed = true;
      this.out.toSession(s.id, { type: "cancel", sessionID: s.id, streamId: s.answer.streamId });
    }
    this.setPhase(s, "interrupted");
  }

  onBargeInFalse(sessionID: string) {
    const s = this.sessions.get(sessionID);
    if (!s) return;
    if (s.phase === "interrupted") this.setPhase(s, "speaking");
  }

  async onTranscript(
    sessionID: string,
    text: string,
    opts: {
      bargeIn: boolean;
      spokenOver?: string;
      lang?: string;
      directory?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      modelLabel?: string;
    },
  ): Promise<string> {
    const raw = text.trim();
    if (!raw) return "empty";
    // A transcript may create a session ONLY when live was explicitly armed for
    // this directory by the cockpit's live button (`pendingLive`). This keeps
    // the documented new-session flow without letting a stray STT resurrect a
    // streamer on an existing, live-off session.
    if (!sessionID) {
      const dir = opts.directory || [...this.pendingLive][0];
      if (!dir || !this.pendingLive.has(dir)) return "no-session";
      // New session: the browser owns session creation. Keep the same echo/noise
      // triage as an established turn, then ask the cockpit to type the words
      // into OpenCode Web's composer and press Send. Never materialize here —
      // that created a daemon-side session and left an orphan streamer behind.
      if (this.decision?.isReady) {
        const triage = await this.decision.triageVoice(raw, {
          speaking: opts.bargeIn,
          busy: false,
          hasScreenAnswer: false,
        });
        if (triage === "noise") {
          this.out.toSession("", { type: "heard", sessionID: "", raw, corrected: raw, decision: "quiet(local)" });
          return "quiet";
        }
        if (triage === "stop") {
          this.out.toSession("", { type: "heard", sessionID: "", raw, corrected: raw, decision: "control:stop(local)" });
          return "control:stop";
        }
      }
      // A virgin turn still goes through the decision layer. The virtual
      // session is in-memory only: no main session is fabricated on the server.
      const prevVirtual = this.sessions.get("");
      if (prevVirtual && prevVirtual.directory && prevVirtual.directory !== dir) {
        this.discardVirtualSession();
      }
      const s = this.ensureSession("", dir);
      s.live = true;
      s.liveRequested = true;
      this.setLanguage(s, opts.lang);
      if (!s.streamer) {
        await this.startStreamer(s);
        if (!s.streamer) return "no-streamer";
      }
      this.out.toSession("", { type: "heard", sessionID: "", raw, corrected: raw, decision: "…" });
      const lexicon = await this.lexiconFor(dir);
      const candidates = candidatesFor(raw, lexicon, this.registry.aliases(), { limit: this.cfg.lexicon.candidateTerms });
      const lines = [
        "[VOICE]",
        `transcript: ${raw}`,
        `directory: ${dir}`,
        `delegation: ${s.prefs.noDelegate ? DELEGATION_DISABLED : "enabled"}`,
        `language: ${s.lang}`,
        "session: new (not created yet)",
      ];
      if (opts.bargeIn) lines.push(`spoken_over: ${excerpt(opts.spokenOver ?? "", 300)}`);
      if (candidates.length) {
        lines.push("candidates:");
        for (const c of candidates) lines.push(`- "${c.heard}" -> ${c.term}`);
      }
      const res = await this.askStreamer(s, "voice", lines.join("\n"), this.cfg.streamer.voiceTimeoutMs, "reply");
      if (!res) {
        this.log.warn("new-session voice: streamer unavailable", { text: raw.slice(0, 120) });
        this.out.toSession("", { type: "heard", sessionID: "", raw, corrected: raw, decision: "silent" });
        return "no-streamer";
      }
      if (res.superseded) return "superseded";
      this.applyDecisions(s, res.decisions, { spoke: res.spoke, source: "voice", transcript: raw, bargeIn: opts.bargeIn, virgin: true });
      return res.decisions.map((d) => d.kind).join(",");
    }
    const s = this.sessions.get(sessionID);
    if (!s || !s.liveRequested || !s.live) return "live_off";
    // The web app may have created this session without the SSE event reaching
    // us first: fold any matching virgin-session streamer binding into it ONLY
    // if this session has no prior history and shares the same directory.
    if (s.userMessages.size <= 1) {
      this.adoptVirtualStreamer(sessionID, s.directory);
    }
    if (opts.agent || opts.model || opts.modelLabel) {
      await this.syncClientMeta(s, { agent: opts.agent, model: opts.model, modelLabel: opts.modelLabel });
    }
    if (!s.streamer) {
      await this.startStreamer(s);
      if (!s.streamer) return "no-streamer";
    }
    s.streamer.dropBeats();
    if (s.answer) {
      s.answer.suppressed = true;
      this.out.toSession(s.id, { type: "cancel", sessionID: s.id, streamId: s.answer.streamId });
    }
    if (s.activeReplyStreamId) {
      this.out.toSession(s.id, { type: "cancel", sessionID: s.id, streamId: s.activeReplyStreamId });
      s.activeReplyStreamId = undefined;
    }
    this.setPhase(s, "thinking");
    this.setLanguage(s, opts.lang);
    // Emit preliminary heard row IMMEDIATELY so the UI records user speech chronologically BEFORE any streamed reply!
    this.out.toSession(s.id, { type: "heard", sessionID: s.id, raw, corrected: raw, decision: "…" });
    const screenAnswer = (s.answer?.fullText.trim() || s.lastAnswer).trim();
    const hasScreenData = screenAnswer.length > 80 || s.recentFindings.length > 0 || s.ledger.turnActions.length > 0;
    let triage: "stop" | "noise" | "answer_from_context" | "pass" = "pass";
    if (this.decision?.isReady && !s.pending) {
      triage = await this.decision.triageVoice(raw, {
        speaking: s.phase === "speaking" || s.phase === "interrupted" || opts.bargeIn,
        busy: s.status === "busy",
        hasScreenAnswer: hasScreenData,
      });
      if (triage === "noise") {
        s.lastHeard = { raw, corrected: raw };
        this.out.toSession(s.id, { type: "heard", sessionID: s.id, raw, corrected: raw, decision: "quiet(local)" });
        if (opts.bargeIn) this.out.toSession(s.id, { type: "resume", sessionID: s.id });
        this.setPhase(s, s.status === "busy" ? "thinking" : "listening");
        return "quiet";
      }
      if (triage === "stop") {
        s.lastHeard = { raw, corrected: raw };
        this.out.toSession(s.id, { type: "heard", sessionID: s.id, raw, corrected: raw, decision: "control:stop(local)" });
        this.applyControl(s, "stop");
        this.setPhase(s, s.status === "busy" ? "thinking" : "listening");
        return "control:stop";
      }
    }
    const lexicon = await this.lexiconFor(s.directory);
    const candidates = candidatesFor(raw, lexicon, this.registry.aliases(), { limit: this.cfg.lexicon.candidateTerms });
    const lines = ["[VOICE]", `transcript: ${raw}`];
    lines.push(`agent: ${s.agent || this.cfg.defaultAgent}`);
    lines.push(`delegation: ${s.prefs.noDelegate ? DELEGATION_DISABLED : "enabled"}`);
    lines.push(`language: ${s.lang}${opts.lang ? ` (${opts.lang})` : ""}`);
    lines.push(`status: ${s.status}${s.answer ? " answering" : ""}`);
    if (opts.bargeIn) lines.push(`spoken_over: ${excerpt(opts.spokenOver ?? s.lastSpoken ?? "", 300)}`);
    else if (s.lastSpoken) lines.push(`last_spoken: ${excerpt(s.lastSpoken, 200)}`);
    const recent = s.recentSpoken.slice(-4).map((r) => r.text);
    if (recent.length) {
      lines.push(`recent_spoken:\n${recent.map((t) => `- ${excerpt(t, 200)}`).join("\n")}`);
    }
    if (s.pending?.kind === "permission") {
      lines.push(`pending_permission: ${s.pending.req.permission} (${s.pending.req.patterns.join(", ")}) [once|always|reject]`);
    } else if (s.pending?.kind === "question") {
      lines.push(`pending_question: ${s.pending.req.questions.map((q) => `${q.question} [${q.options.map((o) => o.label).join(" | ")}]`).join(" ; ")}`);
    }
    if (s.clarify) lines.push(`clarify: "${excerpt(s.clarify.question, 200)}" -> "${excerpt(s.clarify.transcript, 200)}"`);
    if (s.userPrompt) lines.push(`task: ${excerpt(s.userPrompt, 300)}`);
    if (screenAnswer) {
      const answerLimit = triage === "answer_from_context" ? 3200 : 1200;
      lines.push(`answer:\n${screenAnswer.slice(0, answerLimit)}`);
    }
    if (s.recentFindings.length && triage === "answer_from_context") {
      lines.push(`findings:\n${s.recentFindings.slice(-2).join("\n").slice(0, 1200)}`);
    }
    if (s.ledger.turnActions.length) {
      lines.push(`actions_since_last_user_prompt:\n${s.ledger.renderTurnActions({ maxActions: 12, maxChars: triage === "answer_from_context" ? 2600 : 1600 })}`);
    }
    if (s.todo) lines.push(`plan: ${excerpt(s.todo, 300)}`);
    if (triage === "answer_from_context" && hasScreenData) {
      lines.push("triage: answer_from_context");
    }
    if (candidates.length) {
      lines.push("candidates:");
      for (const c of candidates) lines.push(`- "${c.heard}" -> ${c.term}`);
    }
    lines.push(
      s.ledger.renderLiveState({
        screenText: screenAnswer,
        todo: s.todo,
        pendingSummary: s.pending ? this.pendingSummary(s.pending) : undefined,
        screenLimit: triage === "answer_from_context" ? 3200 : 1400,
      }),
    );
    const res = await this.askStreamer(s, "voice", lines.join("\n"), this.cfg.streamer.voiceTimeoutMs, "reply");
    if (!res) {
      if (s.prefs.noDelegate) {
        // Context-only mode is deterministic: never fall back to injecting raw
        // speech into the main session when the streamer is unavailable.
        this.log.warn("voice: streamer unavailable in context-only mode, refusing fallback inject", { sessionID });
        this.out.toSession(s.id, { type: "heard", sessionID: s.id, raw, corrected: raw, decision: "quiet(context_only:streamer_unavailable)" });
        return "context_only:no_streamer";
      }
      // The streamer is unreachable: the safest useful thing is to queue the raw text.
      this.log.warn("voice: streamer unavailable, injecting raw transcript", { sessionID });
      this.scheduleInject(s, raw, "queue");
      this.out.toSession(s.id, { type: "heard", sessionID: s.id, raw, corrected: raw, decision: "inject:queue(fallback)" });
      return "inject:fallback";
    }
    if (res.superseded) {
      this.out.toSession(s.id, { type: "heard", sessionID: s.id, raw, corrected: raw, decision: "superseded" });
      return "superseded";
    }
    const hadClarify = Boolean(s.clarify);
    if (hadClarify && !res.decisions.some((d) => d.kind === "clarify")) s.clarify = undefined;
    this.applyDecisions(s, res.decisions, { spoke: res.spoke, source: "voice", transcript: raw, bargeIn: opts.bargeIn });
    if (s.phase === "thinking" && !s.clarify) this.setPhase(s, s.status === "busy" ? "thinking" : s.pending ? "waiting_user" : "listening");
    return res.decisions.map((d) => d.kind).join(",");
  }

  /**
   * Create the session the user is about to talk to, and hand the cockpit its
   * address. This is the voice equivalent of typing into the new-session
   * composer and pressing enter: OpenCode owns the session, the web UI shows
   * it, and everything after this point is the ordinary path.
   */
  private async materialize(
    directory: string | undefined,
    meta?: { agent?: string; model?: { providerID: string; modelID: string }; modelLabel?: string },
  ): Promise<string | undefined> {
    const dir = directory || [...this.pendingLive][0];
    if (!dir) {
      this.log.error("cannot create a session: no directory known");
      return undefined;
    }
    const pendingMeta = this.pendingMetaByDir.get(dir);
    this.pendingMetaByDir.delete(dir);
    const agent = meta?.agent || pendingMeta?.agent;
    const label = meta?.modelLabel || pendingMeta?.modelLabel;
    const model = meta?.model || pendingMeta?.model || (label ? await this.resolveModelLabel(label, dir) : undefined);
    try {
      const created = await this.client.createSession(dir, {
        ...(agent ? { agent } : {}),
        ...(model?.providerID && model?.modelID ? { model } : {}),
      });
      this.pendingLive.delete(dir);
      const s = this.ensureSession(created.id, created.directory || dir);
      this.applySessionInfo(s, { ...created, ...(agent && !created.agent ? { agent } : {}), ...(model && !created.model ? { model } : {}) });
      s.live = true;
      s.liveRequested = true;
      this.log.info("session created for a voice turn", { sessionID: created.id, directory: dir });
      this.out.rebind(
        "",
        created.id,
        {
          type: "navigate",
          sessionID: created.id,
          directory: created.directory || dir,
          url: sessionUrl(created.directory || dir, created.id),
        },
        created.directory || dir,
      );
      this.setPhase(s, "thinking");
      await this.startStreamer(s);
      return created.id;
    } catch (e) {
      this.log.error("session creation failed", { directory: dir, error: e instanceof Error ? e.message : String(e) });
      return undefined;
    }
  }

  // ---- actions on the main session ----------------------------------------

  private scheduleInject(s: Session, text: string, mode: "queue" | "interrupt") {
    if (s.prefs.noDelegate) {
      this.log.info("scheduleInject refused by context-only mode", { sessionID: s.id });
      return;
    }
    this.clearInject(s);
    const id = `inj_${randomUUID().slice(0, 8)}`;
    const delay = this.cfg.streamer.injectDelayMs;
    const now = Date.now();
    const timer = setTimeout(() => {
      s.pendingInject = undefined;
      s.ledger.setPendingInject(undefined);
      void this.executeInject(s, id, text, mode);
    }, delay);
    s.pendingInject = { id, text, mode, timer };
    s.ledger.setPendingInject({ text, mode, at: now });
    this.out.toSession(s.id, { type: "inject_pending", sessionID: s.id, injectId: id, text, mode, executeAt: now + delay });
  }

  cancelInject(sessionID: string, injectId: string): boolean {
    const s = this.sessions.get(sessionID);
    if (!s?.pendingInject || s.pendingInject.id !== injectId) return false;
    this.clearInject(s);
    this.out.toSession(s.id, { type: "inject_done", sessionID: s.id, injectId, ok: false, error: "cancelled" });
    return true;
  }

  private clearInject(s: Session, reason?: string) {
    const pending = s.pendingInject;
    if (pending) clearTimeout(pending.timer);
    s.pendingInject = undefined;
    s.ledger.setPendingInject(undefined);
    if (pending && reason) {
      this.out.toSession(s.id, { type: "inject_done", sessionID: s.id, injectId: pending.id, ok: false, error: reason });
    }
  }

  private async executeInject(s: Session, id: string, text: string, mode: "queue" | "interrupt") {
    if (s.prefs.noDelegate) {
      this.log.info("executeInject refused by context-only mode", { sessionID: s.id });
      this.out.toSession(s.id, { type: "inject_done", sessionID: s.id, injectId: id, ok: false, error: "context_only" });
      return;
    }
    if (!s.id || !s.directory) {
      this.log.error("inject without a session", { sessionID: s.id, directory: s.directory });
      this.out.toSession(s.id, { type: "inject_done", sessionID: s.id, injectId: id, ok: false, error: "no session" });
      return;
    }
    try {
      if (mode === "interrupt" && s.status === "busy") {
        await this.client.abort(s.id, s.directory);
        await this.waitForIdle(s, 4000);
      }
      s.ledger.setTask(text);
      s.injectedTexts.push(text);
      if (s.injectedTexts.length > 20) s.injectedTexts.shift();
      await this.client.promptAsync(s.id, s.directory, {
        agent: s.agent,
        model: s.model && s.model.modelID ? s.model : undefined,
        parts: [{ type: "text", text }],
      });
      this.registry.appendFeed(s.id, { kind: "inject", time: Date.now(), text });
      this.out.toSession(s.id, { type: "inject_done", sessionID: s.id, injectId: id, ok: true });
      this.log.info("injected", { sessionID: s.id, mode, text: text.slice(0, 120) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error("inject failed", { sessionID: s.id, error: msg });
      this.out.toSession(s.id, { type: "inject_done", sessionID: s.id, injectId: id, ok: false, error: msg });
      void this.askSystem(s, "inject_failed", msg);
    }
  }

  private waitForIdle(s: Session, timeoutMs: number): Promise<void> {
    if (s.status === "idle") return Promise.resolve();
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (s.status === "idle" || Date.now() - started > timeoutMs) return resolve();
        setTimeout(tick, 100);
      };
      tick();
    });
  }

  private async answerPermission(s: Session, answer: "once" | "always" | "reject") {
    const p = s.pending;
    if (p?.kind !== "permission") {
      if (Date.now() - (s.lastPermissionRepliedAt ?? 0) > 3000) {
        void this.askSystem(s, "no_pending_permission");
      }
      return;
    }
    try {
      await this.client.respondPermission(s.id, s.directory, p.req.id, answer);
      s.lastPermissionRepliedAt = Date.now();
      this.clearPending(s);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error("permission reply failed", { error: msg });
      void this.askSystem(s, "permission_reply_failed", msg);
    }
  }

  private async answerQuestion(s: Session, answers: string[][]) {
    const p = s.pending;
    if (p?.kind !== "question") {
      if (Date.now() - (s.lastQuestionRepliedAt ?? 0) > 3000) {
        void this.askSystem(s, "no_pending_question");
      }
      return;
    }
    try {
      // Map spoken labels onto the real option labels when they are close.
      const mapped = p.req.questions.map((q, i) => {
        const given = answers[i] ?? answers[0] ?? [];
        return given.map((a) => q.options.find((o) => o.label.toLowerCase() === a.toLowerCase())?.label ?? a);
      });
      await this.client.replyQuestion(s.directory, p.req.id, mapped, s.id);
      s.lastQuestionRepliedAt = Date.now();
      this.clearPending(s);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.log.error("question reply failed", { error: msg });
      void this.askSystem(s, "question_reply_failed", msg);
    }
  }

  /**
   * The session language follows the user's speech. A recognizer tag such as
   * "fr-FR" or a Whisper detection such as "french" both resolve to a code the
   * voices are keyed by; unknown or "auto" values leave the session as it is.
   */
  setLanguage(s: Session, tag: string | undefined) {
    const code = shortLang(tag);
    if (!code || code === "auto" || code === s.lang) return;
    if (this.cfg.speech.languages.length && !this.cfg.speech.languages.includes(code)) {
      this.log.debug("language outside configured set, kept", { sessionID: s.id, code });
    }
    s.lang = code;
    this.registry.setPrefs(s.id, { lang: code });
    this.log.info("session language", { sessionID: s.id, lang: code });
  }

  applyControl(s: Session, action: ControlAction) {
    switch (action) {
      case "mute":
        s.prefs.muted = true;
        this.registry.setPrefs(s.id, { muted: true });
        this.out.toSession(s.id, { type: "control", sessionID: s.id, action });
        break;
      case "unmute":
        s.prefs.muted = false;
        this.registry.setPrefs(s.id, { muted: false });
        this.out.toSession(s.id, { type: "control", sessionID: s.id, action });
        break;
      case "stop":
        this.out.toSession(s.id, { type: "cancel", sessionID: s.id });
        s.streamer?.dropBeats();
        break;
      case "repeat":
        if (s.lastSpoken) this.enqueueSpeech(s, "reply", s.lastSpoken, 0);
        break;
      case "slower":
      case "faster":
        this.out.toSession(s.id, { type: "control", sessionID: s.id, action });
        break;
      case "digest":
      case "full":
        s.prefs.digest = action === "digest";
        this.registry.setPrefs(s.id, { digest: s.prefs.digest });
        if (s.answer) s.answer.suppressed = s.prefs.digest;
        this.out.toSession(s.id, { type: "control", sessionID: s.id, action });
        break;
      case "no_delegate":
      case "delegate": {
        const off = action === "no_delegate";
        if (!s.id) {
          // Virtual new-session page: persist the global default, not key "".
          this.setDefaultNoDelegate(off);
        } else {
          s.prefs.noDelegate = off;
          this.registry.setPrefs(s.id, { noDelegate: off });
          if (off) this.clearInject(s, "context_only");
        }
        this.out.toSession(s.id, { type: "control", sessionID: s.id, action });
        this.out.broadcastStatus?.();
        break;
      }
    }
  }

  /** Effective context-only default for sessions created before a session id exists. */
  get defaultNoDelegate(): boolean {
    return this.registry.prefs("*").noDelegate ?? false;
  }

  /** Persist the context-only default for sessions created from the new-session page. */
  setDefaultNoDelegate(enabled: boolean) {
    this.registry.setPrefs("*", { noDelegate: enabled });
    const virtual = this.sessions.get("");
    if (virtual) virtual.prefs.noDelegate = enabled;
  }

  setPrefs(
    sessionID: string,
    prefs: {
      digest?: boolean;
      muted?: boolean;
      noDelegate?: boolean;
      lang?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      modelLabel?: string;
    },
  ) {
    if (!sessionID) return;
    const s = this.sessions.get(sessionID);
    if (!s) return;
    if (prefs.digest !== undefined) {
      s.prefs.digest = prefs.digest;
      // Make the summary toggle take effect on the answer already in flight,
      // not only on the next one, and echo it to the other cockpits.
      if (s.answer) s.answer.suppressed = prefs.digest;
      this.out.toSession(s.id, { type: "control", sessionID: s.id, action: prefs.digest ? "digest" : "full" });
    }
    if (prefs.muted !== undefined) s.prefs.muted = prefs.muted;
    if (prefs.noDelegate !== undefined) {
      s.prefs.noDelegate = prefs.noDelegate;
      if (s.prefs.noDelegate) this.clearInject(s, "context_only");
      this.out.toSession(s.id, { type: "control", sessionID: s.id, action: s.prefs.noDelegate ? "no_delegate" : "delegate" });
      this.out.broadcastStatus?.();
    }
    if (prefs.lang !== undefined) this.setLanguage(s, prefs.lang);
    this.registry.setPrefs(sessionID, { digest: prefs.digest, muted: prefs.muted, noDelegate: prefs.noDelegate });
    if (prefs.agent || prefs.model || prefs.modelLabel) {
      void this.syncClientMeta(s, { agent: prefs.agent, model: prefs.model, modelLabel: prefs.modelLabel });
    }
  }

  private async resolveModelLabel(label: string, directory?: string): Promise<{ providerID: string; modelID: string } | undefined> {
    const norm = label.trim().toLowerCase().replace(/\s+/g, " ");
    if (!norm) return undefined;
    const now = Date.now();
    if (this.modelLabelIndex.size === 0 || now - this.modelsLoadedAt > 60_000) {
      try {
        const [providers, models] = await Promise.all([this.client.listProviders(directory), this.client.listModels(directory)]);
        const provNameById = new Map(providers.map((p) => [p.id, p.name]));
        this.modelLabelIndex.clear();
        for (const m of models) {
          if (!m.providerID || !m.id) continue;
          const ref = { providerID: m.providerID, modelID: m.id };
          const provName = provNameById.get(m.providerID) ?? m.providerID;
          this.modelLabelIndex.set(`${provName} / ${m.name}`.toLowerCase().replace(/\s+/g, " "), ref);
          this.modelLabelIndex.set(`${m.providerID} / ${m.name}`.toLowerCase().replace(/\s+/g, " "), ref);
          this.modelLabelIndex.set(`${m.providerID}/${m.id}`.toLowerCase(), ref);
          if (!this.modelLabelIndex.has(m.name.toLowerCase().replace(/\s+/g, " "))) {
            this.modelLabelIndex.set(m.name.toLowerCase().replace(/\s+/g, " "), ref);
          }
        }
        this.modelsLoadedAt = now;
      } catch {
        // leave existing cache intact
      }
    }
    return this.modelLabelIndex.get(norm);
  }

  private async syncClientMeta(
    s: Session,
    meta: { agent?: string; model?: { providerID: string; modelID: string }; modelLabel?: string },
  ) {
    const prevAgent = s.agent;
    const prevModelKey = s.model?.providerID ? `${s.model.providerID}/${s.model.modelID}` : "";
    let agentChanged = false;
    let modelChanged = false;

    const resolvedModel =
      meta.model?.providerID && meta.model?.modelID
        ? meta.model
        : meta.modelLabel
          ? await this.resolveModelLabel(meta.modelLabel, s.directory)
          : undefined;

    // Only accept an agent id present in the canonical /api/agent catalog;
    // never push a DOM-scraped label back onto the real server session.
    if (meta.agent) {
      await this.ensureAgentDescriptions(s.directory);
      const lower = meta.agent.toLowerCase();
      // With a catalog, require an exact canonical match. Without one (v1 mode),
      // accept only lowercase built-in-shaped ids, never display names like "Build".
      const canonical = this.agentCatalogCache.length
        ? this.agentCatalogCache.find((a) => a.id.toLowerCase() === lower || a.name?.toLowerCase() === lower)?.id
        : (/^[a-z][a-z0-9-]*$/.test(meta.agent) ? meta.agent : undefined);
      if (canonical && canonical !== s.agent) {
        s.agent = canonical;
        agentChanged = true;
      }
    }
    if (resolvedModel?.providerID && resolvedModel?.modelID) {
      const nextKey = `${resolvedModel.providerID}/${resolvedModel.modelID}`;
      if (nextKey !== prevModelKey) {
        s.model = { providerID: resolvedModel.providerID, modelID: resolvedModel.modelID };
        modelChanged = true;
      }
    }

    if (agentChanged || modelChanged) {
      const modelKey = s.model?.providerID ? `${s.model.providerID}/${s.model.modelID}` : undefined;
      s.ledger.setMeta({ agent: s.agent, modelKey, directory: s.directory });
    }
    if (modelChanged && s.model) {
      await s.streamer?.syncMainModel(s.model);
    }
    if (agentChanged && s.agent !== prevAgent && s.live && s.streamer) {
      this.log.info("synced agent from cockpit UI", { sessionID: s.id, from: prevAgent || "(default)", to: s.agent });
      await this.reseed(s);
    }
  }

  private async reseed(s: Session) {
    if (!s.streamer) return;
    const lexicon = await this.lexiconFor(s.directory);
    await s.streamer.seed(this.contextBlock(s, lexicon)).catch(() => undefined);
  }

  /** Called on startup: re-attach persisted bindings so restarts are seamless. */
  restoreBindings() {
    for (const [mainID, binding] of Object.entries(this.registry.bindings())) {
      const s = this.ensureSession(mainID, binding.directory);
      s.streamerID = binding.streamerID;
      this.streamerIDs.set(binding.streamerID, mainID);
    }
  }

  dispose() {
    for (const s of this.sessions.values()) {
      s.beats.dispose();
      s.streamer?.dispose();
      if (s.pending?.timer) clearTimeout(s.pending.timer);
      this.clearInject(s);
    }
    for (const t of this.lexiconRefresh.values()) clearTimeout(t);
  }
}

/**
 * The address of a session in OpenCode Web: `/:base64(directory)/session/:id`.
 * Base64 of the directory is how the app itself encodes it in the path.
 */
export function sessionUrl(directory: string, sessionID: string): string {
  return `/${Buffer.from(directory, "utf8").toString("base64")}/session/${encodeURIComponent(sessionID)}`;
}

/** Strip residual Markdown/formatting from spoken replies so TTS never reads asterisks or hashes aloud. */
export function cleanSpokenText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[*_`~]/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\s*—\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim();
}

let cachedContract: string | undefined;

function loadStreamerContract(): string {
  if (cachedContract !== undefined) return cachedContract;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, "agent", "streamer.md");
    if (existsSync(candidate)) {
      const raw = readFileSync(candidate, "utf8");
      cachedContract = raw.replace(/^---[\s\S]*?---\s*/, "").trim();
      return cachedContract;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cachedContract = "";
  return "";
}
