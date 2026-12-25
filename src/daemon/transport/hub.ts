import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { PROTOCOL_VERSION, type ClientMessage, type DaemonStatus, type ServerMessage, type Utterance } from "../../shared/protocol.js";
import type { Config } from "../config.js";
import type { Logger, ScopedLogger } from "../log.js";
import type { Orchestrator, Outbound } from "../core/orchestrator.js";
import { SttEngine } from "../engines/stt.js";
import type { TtsEngine } from "../engines/tts.js";
import type { DecisionEngine } from "../engines/decision.js";

/**
 * HTTP + WebSocket front door for the browser cockpit (through the Lens
 * reverse proxy) and for any local tool that wants to inject a transcript.
 * Also elects, per session, the one cockpit that speaks.
 */

type Client = {
  id: string;
  ws: WebSocket;
  sessionID?: string;
  directory?: string;
  /** Origin header of the real web app the cockpit is running in. */
  origin?: string;
  /** True when the cockpit is a remote mobile browser (Android/iOS). */
  isMobile?: boolean;
  visible: boolean;
  attachedAt: number;
  alive: boolean;
};

export type HubDeps = {
  cfg: Config;
  logger: Logger;
  tts: TtsEngine;
  stt: SttEngine;
  decision?: DecisionEngine;
  version: string;
  /** Persists the global STT mode so it survives a daemon restart. */
  onSttMode?: (mode: "auto" | "hex" | "browser" | "url") => void;
};

export class Hub implements Outbound {
  readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly clients = new Map<string, Client>();
  private readonly log: ScopedLogger;
  private readonly hexStt: SttEngine;
  private orchestrator!: Orchestrator;
  private heartbeat?: NodeJS.Timeout;

  constructor(private readonly deps: HubDeps) {
    this.log = deps.logger.scope("hub");
    // Dedicated Hex-backed engine: the OpenAI-compatible endpoint below never
    // recurses through the configurable engine when that one is in `url` mode.
    this.hexStt = new SttEngine({ ...deps.cfg.stt, mode: "hex" }, deps.logger.scope("stt-http"));
    this.server = createServer((req, res) => void this.handleHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== "/ws/stream" && url.pathname !== "/__stream__/ws/stream") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) =>
        this.onConnection(ws, url, req.headers.origin, req.headers["user-agent"]),
      );
    });
  }

  attach(orchestrator: Orchestrator) {
    this.orchestrator = orchestrator;
  }

  listen(): Promise<{ port: number }> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.deps.cfg.port, this.deps.cfg.host, () => {
        const addr = this.server.address();
        const port = typeof addr === "object" && addr ? addr.port : this.deps.cfg.port;
        this.heartbeat = setInterval(() => this.pingAll(), 25000);
        this.heartbeat.unref?.();
        resolve({ port });
      });
    });
  }

  async close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const c of this.clients.values()) c.ws.close(1001, "daemon shutting down");
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // ---- Outbound -----------------------------------------------------------

  toSession(sessionID: string, msg: ServerMessage) {
    for (const c of this.clients.values()) if (c.sessionID === sessionID) this.send(c, msg);
  }

  updateDirectory(sessionID: string, directory: string) {
    for (const c of this.clients.values()) {
      if (c.sessionID === sessionID) c.directory = directory;
    }
  }

  /**
   * A cockpit that was on the new-session page now belongs to a real session.
   * Rebinding before sending means the notification and everything after it
   * reach the same cockpit.
   */
  rebind(from: string, to: string, msg: ServerMessage, directory?: string) {
    const moved = [...this.clients.values()].filter(
      (c) => (c.sessionID ?? "") === from && (from !== "" || !directory || !c.directory || c.directory === directory),
    );
    for (const c of moved) {
      c.sessionID = to;
      if (directory) c.directory = directory;
      c.attachedAt = Date.now();
      this.send(c, msg);
    }
    this.log.info("cockpits rebound", { from: from || "(new session)", to, directory, count: moved.length });
  }

  speak(utterance: Utterance) {
    const speaker = this.speakerFor(utterance.sessionID);
    if (speaker) {
      this.send(speaker, { type: "speak", utterance });
      return;
    }
    // Nobody is looking at this session: urgent items go to a cockpit in the same directory.
    if (utterance.kind !== "blocked") return;
    const s = this.orchestrator.sessions.get(utterance.sessionID);
    const fallback = [...this.clients.values()]
      .filter((c) => c.sessionID && c.sessionID !== utterance.sessionID && (!s?.directory || c.directory === s.directory || this.orchestrator.sessions.get(c.sessionID)?.directory === s?.directory))
      .sort((a, b) => Number(b.visible) - Number(a.visible) || b.attachedAt - a.attachedAt)[0];
    if (fallback) {
      const label = s?.title ? s.title : utterance.sessionID;
      this.send(fallback, { type: "speak", utterance: { ...utterance, sessionLabel: label } });
    }
  }

  originFor(sessionID: string): string | undefined {
    const clients = [...this.clients.values()].filter((c) => c.origin);
    if (sessionID) return clients.find((c) => c.sessionID === sessionID)?.origin;
    // Virgin session: the cockpit reports an empty or absent session id.
    return clients.find((c) => !c.sessionID)?.origin ?? clients[0]?.origin;
  }

  isMobileFor(sessionID: string): boolean {
    const candidates = [...this.clients.values()]
      .filter((c) => (sessionID ? c.sessionID === sessionID : !c.sessionID) && c.ws.readyState === WebSocket.OPEN)
      .sort((a, b) => Number(b.visible) - Number(a.visible) || b.attachedAt - a.attachedAt);
    return Boolean(candidates[0]?.isMobile);
  }

  liveSessionsIn(directory: string): string[] {
    const out = new Set<string>();
    for (const c of this.clients.values()) {
      if (!c.sessionID) continue;
      const s = this.orchestrator.sessions.get(c.sessionID);
      if (s?.directory === directory && s.live) out.add(c.sessionID);
    }
    return [...out];
  }

  private speakerFor(sessionID: string): Client | undefined {
    return [...this.clients.values()]
      .filter((c) => c.sessionID === sessionID && c.ws.readyState === WebSocket.OPEN)
      .sort((a, b) => Number(b.visible) - Number(a.visible) || b.attachedAt - a.attachedAt)[0];
  }

  // ---- websocket ----------------------------------------------------------

  private onConnection(ws: WebSocket, url: URL, origin?: string, userAgent?: string) {
    const isMobile = typeof userAgent === "string" && /android|iphone|ipad|mobile/i.test(userAgent);
    const client: Client = { id: randomUUID(), ws, visible: true, attachedAt: Date.now(), alive: true, origin, isMobile };
    this.clients.set(client.id, client);
    const sessionFromUrl = url.searchParams.get("session") ?? undefined;
    if (sessionFromUrl) client.sessionID = sessionFromUrl;
    this.log.info("cockpit connected", { id: client.id, session: sessionFromUrl, clients: this.clients.size });
    void this.status().then((status) => this.send(client, { type: "hello", status, speakerToken: client.id }));
    ws.on("pong", () => (client.alive = true));
    ws.on("message", (data) => void this.onMessage(client, data.toString()));
    ws.on("close", () => {
      this.clients.delete(client.id);
      this.log.info("cockpit disconnected", { id: client.id, clients: this.clients.size });
    });
    ws.on("error", (err) => this.log.warn("cockpit socket error", { id: client.id, error: err.message }));
  }

  private pingAll() {
    for (const c of this.clients.values()) {
      if (!c.alive) {
        c.ws.terminate();
        this.clients.delete(c.id);
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        // closed underneath us
      }
    }
  }

  private async onMessage(client: Client, raw: string) {
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      this.send(client, { type: "error", message: "invalid json" });
      return;
    }
    try {
      switch (msg.type) {
        case "attach": {
          if (msg.protocol !== PROTOCOL_VERSION) {
            this.send(client, { type: "reload", reason: `protocol ${msg.protocol} != ${PROTOCOL_VERSION}` });
            return;
          }
          const prevSessionID = client.sessionID;
          client.sessionID = msg.sessionID;
          if (msg.directory) client.directory = msg.directory;
          client.visible = msg.visible;
          client.attachedAt = Date.now();
          // If the user switched sessions without clicking live off, put the old
          // session cleanly to standby when no other client is still following it.
          if (prevSessionID !== undefined && prevSessionID !== msg.sessionID) {
            const stillFollowed = [...this.clients.values()].some((c) => c !== client && c.sessionID === prevSessionID);
            if (!stillFollowed) void this.orchestrator.setLive(prevSessionID, false);
          }
          this.orchestrator.prewarm(msg.sessionID, client.directory, { agent: msg.agent, model: msg.model, modelLabel: msg.modelLabel });
          const snap = msg.sessionID ? this.orchestrator.snapshot(msg.sessionID) : undefined;
          if (snap) {
            this.send(client, { type: "state", sessionID: msg.sessionID, state: snap.state, blocked: snap.blocked, noDelegate: snap.noDelegate });
            this.send(client, { type: "lexicon", sessionID: msg.sessionID, phrases: this.orchestrator.phrasesFor(msg.sessionID) });
          } else if (!msg.sessionID) {
            // New-session page: give the chip an authoritative default on SPA navigation.
            void this.status().then((status) => this.send(client, { type: "status", status }));
          }
          const targetSid = msg.sessionID;
          void this.orchestrator.historyFor(targetSid).then((entries) => {
            if (client.sessionID === targetSid) {
              this.send(client, { type: "history", sessionID: targetSid, entries });
            }
          });
          return;
        }
        case "detach": {
          const prev = client.sessionID;
          if (client.sessionID === msg.sessionID) client.sessionID = undefined;
          if (prev && prev === msg.sessionID) {
            const stillFollowed = [...this.clients.values()].some((c) => c !== client && c.sessionID === prev);
            if (!stillFollowed) void this.orchestrator.setLive(prev, false);
          }
          return;
        }
        case "live": {
          const prev = client.sessionID;
          client.sessionID = msg.sessionID;
          if (msg.directory) client.directory = msg.directory;
          if (msg.enabled && prev !== undefined && prev !== msg.sessionID) {
            const stillFollowed = [...this.clients.values()].some((c) => c !== client && c.sessionID === prev);
            if (!stillFollowed) void this.orchestrator.setLive(prev, false);
          }
          const snap = await this.orchestrator.setLive(msg.sessionID, msg.enabled, client.directory, msg.lang, {
            agent: msg.agent,
            model: msg.model,
            modelLabel: msg.modelLabel,
          });
          if (!snap) this.send(client, { type: "error", message: "no_directory" });
          else {
            this.send(client, { type: "state", sessionID: msg.sessionID, state: snap.state, blocked: snap.blocked, noDelegate: snap.noDelegate });
            if (msg.enabled) {
              const entries = await this.orchestrator.historyFor(msg.sessionID);
              if (client.sessionID === msg.sessionID) {
                this.send(client, { type: "history", sessionID: msg.sessionID, entries });
              }
            }
          }
          this.broadcastStatus();
          return;
        }
        case "transcript":
          if (msg.directory) client.directory = msg.directory;
          await this.orchestrator.onTranscript(msg.sessionID, msg.text, {
            bargeIn: msg.bargeIn,
            spokenOver: msg.spokenOver,
            lang: msg.lang,
            directory: msg.directory ?? client.directory,
            agent: msg.agent,
            model: msg.model,
            modelLabel: msg.modelLabel,
          });
          return;
        case "barge_in":
          this.orchestrator.onBargeIn(msg.sessionID);
          return;
        case "barge_in_false":
          this.orchestrator.onBargeInFalse(msg.sessionID);
          return;
        case "spoken":
          this.orchestrator.onSpoken(msg.sessionID, msg.utteranceId, msg.completed, msg.heardText);
          return;
        case "prefs":
          if (!msg.sessionID && msg.noDelegate !== undefined) {
            this.orchestrator.setDefaultNoDelegate(msg.noDelegate);
            this.broadcastStatus();
            return;
          }
          this.orchestrator.setPrefs(msg.sessionID, {
            digest: msg.digest,
            muted: msg.muted,
            noDelegate: msg.noDelegate,
            lang: msg.lang,
            agent: msg.agent,
            model: msg.model,
            modelLabel: msg.modelLabel,
          });
          return;
        case "control": {
          const s = this.orchestrator.sessions.get(msg.sessionID);
          if (s) this.orchestrator.applyControl(s, msg.action);
          return;
        }
        case "visible":
          client.visible = msg.visible;
          return;
        case "cancel_inject":
          this.orchestrator.cancelInject(msg.sessionID, msg.injectId);
          return;
        case "stt_mode":
          this.deps.stt.setMode(msg.mode);
          this.deps.onSttMode?.(msg.mode);
          await this.deps.stt.check(true);
          this.broadcastStatus();
          return;
        case "ping":
          this.send(client, { type: "pong", t: msg.t });
          return;
        default:
          this.send(client, { type: "error", message: `unknown message type` });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.log.error("message handling failed", { type: msg.type, error: message });
      this.send(client, { type: "error", message });
    }
  }

  private send(client: Client, msg: ServerMessage) {
    if (client.ws.readyState !== WebSocket.OPEN) return;
    try {
      client.ws.send(JSON.stringify(msg));
    } catch (e) {
      this.log.warn("send failed", { id: client.id, error: e instanceof Error ? e.message : String(e) });
    }
  }

  /** Implement Outbound.broadcastStatus so voice-side controls sync every cockpit. */
  broadcastStatus() {
    void this.status().then((status) => {
      for (const c of this.clients.values()) this.send(c, { type: "status", status });
    });
  }

  async status(): Promise<DaemonStatus> {
    await Promise.all([this.deps.tts.check(), this.deps.stt.check(), this.deps.decision?.check()]);
    return {
      protocol: PROTOCOL_VERSION,
      opencode: this.orchestrator.connection,
      tts: this.deps.tts.describe(),
      stt: this.deps.stt.describe(),
      decision: this.deps.decision?.describe(),
      speech: { languages: this.deps.cfg.speech.languages, default: this.deps.cfg.speech.default },
      defaultNoDelegate: this.orchestrator.defaultNoDelegate,
      agents: await this.orchestrator.agentCatalog(),
      sessions: this.orchestrator.snapshots(),
    };
  }

  // ---- http ---------------------------------------------------------------

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    let path = url.pathname;
    if (path.startsWith("/__stream__")) path = path.slice("/__stream__".length) || "/";
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "content-type, x-session, x-lang, x-mime");
    res.setHeader("access-control-expose-headers", "x-tts-boundaries");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    try {
      if (req.method === "GET" && path === "/health") {
        json(res, 200, { status: "ok", service: "opencode-web-stream", version: this.deps.version, protocol: PROTOCOL_VERSION, opencode: this.orchestrator.connection.connected, clients: this.clients.size });
        return;
      }
      if (req.method === "GET" && path === "/api/status") {
        json(res, 200, await this.status());
        return;
      }
      if (req.method === "GET" && path === "/api/logs") {
        json(res, 200, this.deps.logger.recent(Number(url.searchParams.get("limit") ?? 100)));
        return;
      }
      if (req.method === "GET" && path === "/api/sessions") {
        json(res, 200, this.orchestrator.snapshots());
        return;
      }
      if (req.method === "GET" && path === "/api/lexicon") {
        const sessionID = url.searchParams.get("session") ?? "";
        json(res, 200, { phrases: this.orchestrator.phrasesFor(sessionID) });
        return;
      }
      if (req.method === "POST" && path === "/api/live") {
        const body = (await readJson(req)) as { sessionID: string; enabled: boolean; directory?: string };
        const snap = await this.orchestrator.setLive(body.sessionID, Boolean(body.enabled), body.directory);
        json(res, snap ? 200 : 404, snap ?? { error: "session not found" });
        return;
      }
      if (req.method === "POST" && path === "/api/transcript") {
        const body = (await readJson(req)) as { sessionID: string; text: string; bargeIn?: boolean; lang?: string; directory?: string };
        const decision = await this.orchestrator.onTranscript(body.sessionID, body.text, { bargeIn: Boolean(body.bargeIn), lang: body.lang, directory: body.directory });
        json(res, 200, { decision });
        return;
      }
      if (req.method === "POST" && path === "/api/tts") {
        const body = (await readJson(req)) as { text: string; lang?: string; voice?: string; speed?: number };
        if (!body.text?.trim()) {
          json(res, 400, { error: "text required" });
          return;
        }
        try {
          const out = await this.deps.tts.synthesize(body.text, { voice: body.voice, lang: body.lang, speed: body.speed });
          const headers: Record<string, string | number> = {
            "content-type": out.contentType,
            "content-length": out.bytes.length,
            "cache-control": "no-store",
          };
          if (out.boundaries?.length) {
            const encoded = Buffer.from(JSON.stringify(out.boundaries), "utf8").toString("base64");
            if (encoded.length <= 16384) headers["x-tts-boundaries"] = encoded;
          }
          res.writeHead(200, headers);
          res.end(out.bytes);
        } catch (e) {
          json(res, 502, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      // OpenAI-compatible transcription proxy backed by local Hex. Pointing
      // `stt.url` at this route makes the `url` mode genuinely operational on a
      // bare machine — no external STT service required.
      if (req.method === "POST" && path === "/v1/audio/transcriptions") {
        const contentType = String(req.headers["content-type"] ?? "audio/wav");
        const boundary = /boundary=(.+)/.exec(contentType)?.[1]?.replace(/^"|"$/g, "");
        const raw = await readBody(req, 25 * 1024 * 1024);
        let audio = raw;
        let mime = contentType.split(";")[0] || "audio/wav";
        if (boundary) {
          const marker = Buffer.from(`--${boundary}`);
          const headSep = Buffer.from("\r\n\r\n");
          let from = raw.indexOf(marker);
          while (from >= 0) {
            const start = from + marker.length;
            const next = raw.indexOf(marker, start);
            const end = next >= 0 ? next : raw.length;
            const part = raw.subarray(start, end);
            const headEnd = part.indexOf(headSep);
            if (headEnd >= 0) {
              const head = part.subarray(0, headEnd + headSep.length);
              const body = part.subarray(head.length);
              if (/name="file"/i.test(head.toString("latin1"))) {
                const declared = /Content-Type:\s*([^\r\n]+)/i.exec(head.toString("latin1"))?.[1];
                if (declared) mime = declared.trim();
                audio = body.subarray(0, Math.max(0, body.length - 2));
                break;
              }
            }
            from = next;
          }
        }
        if (audio.length < 250) {
          json(res, 400, { error: "audio too short" });
          return;
        }
        try {
          const language = url.searchParams.get("language") || undefined;
          const result = await this.hexStt.transcribe(audio, { mime, language });
          json(res, 200, { text: result.text, language: result.language ?? language ?? "fr" });
        } catch (e) {
          json(res, 502, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      if (req.method === "POST" && path === "/api/stt") {
        const sessionID = url.searchParams.get("session") ?? String(req.headers["x-session"] ?? "");
        const directory = url.searchParams.get("directory") ?? undefined;
        const lang = url.searchParams.get("lang") ?? String(req.headers["x-lang"] ?? "");
        const apply = url.searchParams.get("apply") !== "0";
        const bargeIn = url.searchParams.get("bargeIn") === "1";
        const spokenOver = url.searchParams.get("spokenOver") ?? undefined;
        const agent = url.searchParams.get("agent") || undefined;
        const modelRaw = url.searchParams.get("model") || "";
        const modelLabel = url.searchParams.get("modelLabel") || undefined;
        const slash = modelRaw.indexOf("/");
        const model = slash > 0 && slash < modelRaw.length - 1 ? { providerID: modelRaw.slice(0, slash), modelID: modelRaw.slice(slash + 1) } : undefined;
        const mime = String(req.headers["content-type"] ?? "audio/wav").split(";")[0];
        const audio = await readBody(req, 25 * 1024 * 1024);
        if (audio.length < 250) {
          json(res, 400, { error: "audio too short" });
          return;
        }
        try {
          const { text, language } = await this.deps.stt.transcribe(audio, {
            mime,
            language: lang || undefined,
            promptTerms: this.orchestrator.phrasesFor(sessionID),
          });
          // A forced language is authoritative; otherwise Whisper's detection is.
          const spoken = lang && lang !== "auto" ? lang : language;
          let decision: string | undefined;
          if (apply && text && (sessionID || directory)) {
            decision = await this.orchestrator.onTranscript(sessionID, text, { bargeIn, spokenOver, lang: spoken, directory, agent, model, modelLabel });
          }
          json(res, 200, { text, language: spoken, decision });
        } catch (e) {
          json(res, 502, { error: e instanceof Error ? e.message : String(e) });
        }
        return;
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      this.log.error("http handler failed", { path, error: e instanceof Error ? e.message : String(e) });
      json(res, 500, { error: e instanceof Error ? e.message : String(e) });
    }
  }
}

function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new Error("body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const buf = await readBody(req, 2 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString("utf8"));
}
