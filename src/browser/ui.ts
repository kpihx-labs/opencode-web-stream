import type { LiveState } from "../shared/protocol.js";

/**
 * The cockpit's surface inside OpenCode Web.
 *
 * Two pieces: a control in the composer's action row whose colour and motion
 * carry the session state, and a transcript strip that shows what was heard,
 * what is being said, and any injection about to be sent — with a moment to
 * cancel it. Nothing here decides anything; it renders state and reports
 * clicks.
 */

export type UiCallbacks = {
  onToggleLive: () => void;
  onToggleMute: () => void;
  onToggleMic: () => void;
  onCancelInject: (injectId: string) => void;
  onStop: () => void;
  onToggleDigest: () => void;
  onToggleNoDelegate: () => void;
  onCycleLang: () => void;
  onToggleSttMode: () => void;
};

export type UiState = {
  live: boolean;
  connected: boolean;
  muted: boolean;
  digest: boolean;
  /** True when delegation is cancelled: streamer answers from context only. */
  noDelegate: boolean;
  /** True until the daemon supplies the authoritative per-session value. */
  noDelegatePending?: boolean;
  state: LiveState;
  serverVoice: boolean;
  serverEars: boolean;
  sttEngine: "browser" | "server" | "hex";
  /** Configured STT mode, distinct from engine availability. */
  sttMode: "auto" | "hex" | "browser" | "url";
  /** Whether the configured local/server engine is actually available. */
  sttAvailable: boolean;
  /** Mic capture enabled: when false nothing is recorded or transcribed. */
  micEnabled: boolean;
  /** "fr-FR", "en-US" or "auto": what the recognizer is asked to hear. */
  lang: string;
  /** True when live cannot start server-side: new session, no known directory. */
  noDir: boolean;
  /** Short id of the session the cockpit is following (mismatch detection). */
  sessionLabel?: string;
};

const STYLE_ID = "opencode-web-stream-style";
const COMPOSER_SELECTORS = [
  'form[data-component="composer"]',
  '[data-component="prompt-input-v2"]',
  '[data-component="session-composer"]',
  '[data-component="session-new-composer"]',
  '[data-component="session-prompt-dock"]',
  '[data-component="prompt-input"]',
].join(", ");

const MODEL_GAP = 10;
const SLOT_GAP = 8;
const VOICE_SLOT = 58;
const STREAM_SLOT = 60;
const RESERVED = VOICE_SLOT + SLOT_GAP + STREAM_SLOT;
const PHONE_STREAM_W = 34;
const PHONE_GAP = 2;
const PHONE_MIN_AVAIL = 80;
const PHONE_PILL_H = 34;
const PHONE_PILL_GAP = 6;
const PHONE_PILL_STREAM_W = 38;

const SPEAKER_ON_SVG = `<svg data-slot="icon-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 6.2H5.2L8.7 3.2V12.8L5.2 9.8H2.5V6.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M11 5.6C11.75 6.3 12.15 7.15 12.15 8C12.15 8.85 11.75 9.7 11 10.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M12.9 3.9C14.1 5.05 14.7 6.45 14.7 8C14.7 9.55 14.1 10.95 12.9 12.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
const SPEAKER_OFF_SVG = `<svg data-slot="icon-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 6.2H5.2L8.7 3.2V12.8L5.2 9.8H2.5V6.2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M11.2 5.8L14.4 10.2M14.4 5.8L11.2 10.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
const MIC_ON_SVG = `<svg data-slot="icon-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="6" y="1.75" width="4" height="8.5" rx="2" stroke="currentColor" stroke-width="1.4"/><path d="M3.75 7.5a4.25 4.25 0 0 0 8.5 0M8 11.75V14M5.5 14h5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;
const MIC_OFF_SVG = `<svg data-slot="icon-svg" width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="6" y="1.75" width="4" height="8.5" rx="2" stroke="currentColor" stroke-width="1.4"/><path d="M3.75 7.5a4.25 4.25 0 0 0 8.5 0M8 11.75V14M5.5 14h5M2 2l12 12" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`;

export class Cockpit {
  private button?: HTMLButtonElement;
  private strip?: HTMLElement;
  private feed?: HTMLElement;
  private statusLabel?: HTMLElement;
  private sessionBadge?: HTMLElement;
  private interimLine?: HTMLElement;
  private injectRow?: HTMLElement;
  private injectCount?: HTMLElement;
  private injectText = "";
  private levelBar?: HTMLElement;
  private pendingHeards: Array<{ row: HTMLElement; raw: string }> = [];
  private readonly announcedSayIds = new Set<string>();
  private observer?: MutationObserver;
  private resizeHandler?: () => void;
  private composer?: HTMLElement;
  private mountParent?: HTMLElement;
  private phoneDockMode: "none" | "touch" | "pill" = "none";
  private injectTimer?: number;
  private collapsed = false;
  /** True while paint() writes, so the observer ignores what those writes queue. */
  private painting = false;
  private attachScheduled = false;
  private state: UiState = {
    live: false,
    connected: false,
    muted: false,
    digest: false,
    noDelegate: false,
    state: "idle",
    serverVoice: false,
    serverEars: false,
    sttEngine: "hex",
    sttMode: "hex",
    sttAvailable: true,
    micEnabled: true,
    lang: "auto",
    noDir: false,
  };

  constructor(private readonly callbacks: UiCallbacks) {}

  mount() {
    injectStyle();
    this.ensureStrip();
    this.attach();
    // OpenCode Web is a single-page app: the composer is replaced on navigation,
    // so the whole document is watched. Painting also writes to the document,
    // and `setAttribute` queues a mutation record even when the value does not
    // change — so an unguarded observer would call itself forever and freeze the
    // tab. Three things prevent that: our own mutations are filtered out, a
    // paint in progress short-circuits the callback, and the work is coalesced
    // into one animation frame.
    this.observer = new MutationObserver((records) => {
      if (this.painting) return;
      if (records.every((record) => isOurs(record.target))) return;
      this.scheduleAttach();
    });
    this.observer.observe(document.documentElement, { childList: true, subtree: true });
    this.resizeHandler = () => this.scheduleAttach();
    window.addEventListener("resize", this.resizeHandler);
    window.visualViewport?.addEventListener("resize", this.resizeHandler);
    window.visualViewport?.addEventListener("scroll", this.resizeHandler);
    document.addEventListener("focusin", this.resizeHandler);
    document.addEventListener("focusout", this.resizeHandler);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.scheduleAttach();
    });
  }

  /** One attach per frame, however many mutations arrived. */
  private scheduleAttach() {
    if (this.attachScheduled) return;
    this.attachScheduled = true;
    const run = () => {
      this.attachScheduled = false;
      this.attach();
    };
    if (!document.hidden && typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  private attach() {
    const runeComposer = document.getElementById("composer");
    const composer = runeComposer ?? document.querySelector<HTMLElement>(COMPOSER_SELECTORS);
    const mobileRune = Boolean(runeComposer && isPhoneViewport());
    const target = runeComposer
      ? mobileRune
        ? this.ensurePhoneDock(runeComposer)
        : this.ensureBarDock(runeComposer)
      : resolveVisibleMount(composer);
    if (!target) return;
    if (!mobileRune) this.clearPhoneMode();
    this.composer = composer ?? target.actions;

    // Re-mount cleanly when V2 switches between desktop composer-actions and mobile bottom bar.
    if (this.button?.isConnected && this.mountParent === target.actions && isVisibleElement(this.button)) {
      this.mountStripNear(this.composer);
      this.paint();
      return;
    }
    this.button?.remove();

    const button = document.createElement("button");
    button.type = "button";
    button.dataset.opencodeStream = "live";
    button.setAttribute("data-component", "icon-button-v2");
    button.setAttribute("data-size", "normal");
    button.setAttribute("data-variant", "ghost-muted");
    if (target.mobile) button.dataset.owsMobile = "1";
    button.className = "ows-button";
    button.innerHTML = `<span class="ows-sr">Live mode</span><span class="ows-waves">${"<i></i>".repeat(4)}</span>`;
    button.addEventListener("mousedown", (event) => {
      // Keep the phone touch bar & software keyboard focused when tapping controls.
      event.preventDefault();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      this.callbacks.onToggleLive();
    });

    const anchor = target.anchor;
    if (anchor) {
      target.actions.insertBefore(button, anchor);
    } else {
      target.actions.append(button);
    }
    this.mountParent = target.actions;
    this.mountStripNear(this.composer);
    this.button = button;
    this.paint();
  }

  /**
   * Independent Stream slot on Rune Web's #composer row. Geometry derives only
   * from native agent/model/send buttons plus fixed constants — no Voice DOM.
   */
  private ensureBarDock(composer: HTMLElement): { actions: HTMLElement; anchor: Element | null; mobile: boolean } {
    let dock = composer.querySelector<HTMLElement>('[data-ows="bar"]');
    if (!dock) {
      dock = document.createElement("div");
      dock.dataset.ows = "bar";
      dock.style.cssText =
        "position:absolute;top:53px;height:28px;display:flex;align-items:center;gap:4px;pointer-events:auto;z-index:5;color:#a1a1aa";
      composer.appendChild(dock);
    }
    dock.style.width = `${STREAM_SLOT}px`;
    const kids = [...composer.children] as HTMLElement[];
    const model = kids.find((el) => (el.textContent ?? "").startsWith("Choose model"));
    const send = kids.find(
      (el) => (el.textContent ?? "").trim() === "Send" || el.getAttribute("aria-label") === "Send",
    );
    let base = model ? model.offsetLeft + model.offsetWidth + MODEL_GAP : 220;
    if (send && base + RESERVED > send.offsetLeft - 6) {
      base = Math.max(8, send.offsetLeft - 6 - RESERVED);
    }
    dock.style.left = `${base + VOICE_SLOT + SLOT_GAP}px`;
    return { actions: dock, anchor: null, mobile: false };
  }

  private clearPhoneMode() {
    this.phoneDockMode = "none";
    document.querySelector('[data-ows="phone-bar"]')?.remove();
    this.strip?.classList.remove("ows-strip-above-pill");
  }

  /**
   * Independent phone slot for Rune Web. When the native touch bar is mounted
   * and leaves room between `!` and `Send`, dock right inside that blank band;
   * otherwise float as a compact pill right above the composer's top-right edge
   * so `Build / OpenCode / Default` are never overlapped and nothing clips.
   */
  private ensurePhoneDock(composer: HTMLElement): { actions: HTMLElement; anchor: Element | null; mobile: boolean } {
    composer.querySelector('[data-ows="bar"]')?.remove();
    let dock = document.querySelector<HTMLElement>('[data-ows="phone-bar"]');
    if (!dock) {
      dock = document.createElement("div");
      dock.dataset.ows = "phone-bar";
      dock.dataset.opencodeStream = "dock";
      document.body.appendChild(dock);
    }
    const compRect = composer.getBoundingClientRect();
    if (compRect.width === 0 || compRect.height === 0 || isRuneOverlayOpen()) {
      dock.style.display = "none";
      return { actions: dock, anchor: null, mobile: true };
    }
    dock.style.display = "flex";
    const touchGap = measureRuneTouchGap(compRect);
    if (touchGap && touchGap.avail >= PHONE_MIN_AVAIL) {
      this.phoneDockMode = "touch";
      dock.dataset.owsMode = "touch";
      const h = Math.min(36, Math.max(30, touchGap.height - 6));
      dock.style.left = `${Math.round(touchGap.right - PHONE_STREAM_W)}px`;
      dock.style.right = "auto";
      dock.style.top = `${Math.round(touchGap.centerY - h / 2)}px`;
      dock.style.width = `${PHONE_STREAM_W}px`;
      dock.style.height = `${h}px`;
      return { actions: dock, anchor: null, mobile: true };
    }
    this.phoneDockMode = "pill";
    dock.dataset.owsMode = "pill";
    const rightPx = Math.max(8, Math.round(window.innerWidth - compRect.right));
    dock.style.left = "auto";
    dock.style.right = `${rightPx}px`;
    dock.style.top = `${Math.max(8, Math.round(compRect.top - PHONE_PILL_H - PHONE_PILL_GAP))}px`;
    dock.style.width = `${PHONE_PILL_STREAM_W}px`;
    dock.style.height = `${PHONE_PILL_H}px`;
    return { actions: dock, anchor: null, mobile: true };
  }

  private mountStripNear(composer: HTMLElement) {
    this.ensureStrip();
    if (!this.strip) return;
    // Always mount the strip directly on `document.body` so it escapes Rune Web's
    // `[data-rune-a11y]` (`pointer-events: none; overflow: hidden; z-index: 1`)
    // stacking context — otherwise Android touch scrolling and taps on chips
    // (including the collapse arrow) are swallowed or blocked.
    if (this.strip.parentElement !== document.body) document.body.appendChild(this.strip);
    const isRuneComposer = composer.id === "composer";
    const dock = composer.closest<HTMLElement>('[data-slot="composer-morph"], [data-component="session-composer-dock"]');
    if (dock || isRuneComposer) {
      const host = dock ?? composer;
      const rect = host.getBoundingClientRect();
      this.strip.classList.add("ows-strip-docked");
      this.strip.classList.toggle("ows-strip-above-pill", this.phoneDockMode === "pill");
      if (rect.width > 0 && rect.height > 0) {
        const gap = this.phoneDockMode === "pill" ? 46 : 8;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        if (isPhoneViewport()) {
          this.strip.style.left = "8px";
          this.strip.style.right = this.collapsed ? "auto" : "8px";
          this.strip.style.width = this.collapsed ? "max-content" : "auto";
          this.strip.style.maxWidth = "calc(100vw - 16px)";
        } else {
          this.strip.style.left = `${Math.max(8, Math.round(rect.left))}px`;
          this.strip.style.right = this.collapsed ? "auto" : `${Math.max(8, Math.round(vw - rect.right))}px`;
          this.strip.style.width = this.collapsed ? "max-content" : "auto";
          this.strip.style.maxWidth = `${Math.max(240, Math.round(rect.width))}px`;
        }
        this.strip.style.bottom = `${Math.max(8, Math.round(vh - rect.top + gap))}px`;
        this.strip.style.transform = this.state.live ? "translateY(0)" : "translateY(12px)";
      }
    } else {
      this.strip.classList.remove("ows-strip-docked", "ows-strip-above-pill");
      this.strip.style.left = "";
      this.strip.style.right = "";
      this.strip.style.width = "";
      this.strip.style.maxWidth = "";
      this.strip.style.bottom = "";
      this.strip.style.transform = "";
    }
  }

  private ensureStrip() {
    if (this.strip?.isConnected) return;
    const strip = document.createElement("div");
    strip.className = "ows-strip";
    strip.dataset.opencodeStream = "strip";
    strip.innerHTML = `
      <div class="ows-header">
        <div class="ows-header-left">
          <div class="ows-meter"><span class="ows-meter-fill"></span></div>
          <span class="ows-status-dot"></span>
          <span class="ows-status-label">Live</span>
          <span class="ows-session-badge" title="Followed session" hidden></span>
        </div>
        <div class="ows-actions" data-stream-controls>
          <button type="button" class="ows-chip ows-chip-mute" data-act="mute" title="Mute or unmute narration">${SPEAKER_ON_SVG}</button>
          <button type="button" class="ows-chip ows-chip-mic" data-act="mic" title="Enable or disable the stream microphone">${MIC_ON_SVG}</button>
          <button type="button" class="ows-chip ows-chip-stt" data-act="stt" title="Speech-to-text engine">stt:hex</button>
          <button type="button" class="ows-chip ows-chip-lang" data-act="lang" title="Listening language">auto</button>
          <button type="button" class="ows-chip" data-act="digest" title="Toggle summary or full answer">summary</button>
          <button type="button" class="ows-chip" data-act="no-delegate" title="Cancel delegation: answer from context only">no-delegate</button>
          <button type="button" class="ows-chip ows-chip-stop" data-act="stop" title="Stop the voice">stop</button>
          <button type="button" class="ows-chip" data-act="clear" title="Clear streamer history">clear</button>
        </div>
        <button type="button" class="ows-chip ows-chip-expand" data-act="collapse" title="Collapse the stream strip">↑</button>
      </div>
      <div class="ows-feed"></div>
      <div class="ows-live-footer">
        <p class="ows-interim" hidden></p>
      </div>`;
    strip.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
    });
    strip.addEventListener("mousedown", (event) => {
      event.stopPropagation();
      if ((event.target as HTMLElement).closest("[data-act]")) {
        event.preventDefault();
      }
    });
    strip.addEventListener("click", (event) => {
      event.stopPropagation();
      const action = (event.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (action === "stop") this.callbacks.onStop();
      else if (action === "mute") this.callbacks.onToggleMute();
      else if (action === "mic") this.callbacks.onToggleMic();
      else if (action === "digest") this.callbacks.onToggleDigest();
      else if (action === "no-delegate") {
        if (!this.state.noDelegatePending) this.callbacks.onToggleNoDelegate();
      }
      else if (action === "lang") this.callbacks.onCycleLang();
      else if (action === "stt") this.callbacks.onToggleSttMode();
      else if (action === "clear") this.clearFeed();
      else if (action === "collapse") this.toggleCollapsed();
    });
    document.body.appendChild(strip);
    this.strip = strip;
    this.feed = strip.querySelector<HTMLElement>(".ows-feed")!;
    this.statusLabel = strip.querySelector<HTMLElement>(".ows-status-label")!;
    this.sessionBadge = strip.querySelector<HTMLElement>(".ows-session-badge")!;
    this.interimLine = strip.querySelector<HTMLElement>(".ows-interim")!;
    this.levelBar = strip.querySelector<HTMLElement>(".ows-meter-fill")!;
  }

  update(patch: Partial<UiState>) {
    Object.assign(this.state, patch);
    this.paint();
  }

  /**
   * Render the current state. Every write goes through a helper that reads
   * first, so a paint that changes nothing touches the DOM not at all — which
   * is what keeps the observer quiet in the common case.
   */
  private paint() {
    this.painting = true;
    try {
      this.ensureStrip();
      const { live, connected, muted, digest, state, noDir } = this.state;
      if (this.button) {
        const label = this.describe();
        setAttr(this.button, "data-state", live ? state : "off");
        this.button.classList.toggle("is-live", live);
        this.button.classList.toggle("is-offline", !connected);
        this.button.classList.toggle("is-nodir", noDir && !live);
        setAttr(this.button, "title", label);
        setAttr(this.button, "aria-pressed", String(live));
        setAttr(this.button, "aria-label", label);
      }
      const muteChip = this.strip?.querySelector<HTMLButtonElement>('[data-act="mute"]');
      if (muteChip) {
        muteChip.classList.toggle("is-on", muted);
        setAttr(muteChip, "aria-pressed", String(muted));
        const icon = muted ? "off" : "on";
        if (muteChip.dataset.icon !== icon) {
          muteChip.dataset.icon = icon;
          muteChip.innerHTML = muted ? SPEAKER_OFF_SVG : SPEAKER_ON_SVG;
          setAttr(muteChip, "title", muted ? "Unmute narration" : "Mute narration");
        }
      }
      const micChip = this.strip?.querySelector<HTMLButtonElement>('[data-act="mic"]');
      if (micChip) {
        const enabled = this.state.micEnabled;
        micChip.classList.toggle("is-on", enabled);
        setAttr(micChip, "aria-pressed", String(enabled));
        const icon = enabled ? "on" : "off";
        if (micChip.dataset.icon !== icon) {
          micChip.dataset.icon = icon;
          micChip.innerHTML = enabled ? MIC_ON_SVG : MIC_OFF_SVG;
          setAttr(micChip, "title", enabled ? "Disable stream microphone" : "Enable stream microphone");
        }
      }
      this.composer?.classList.toggle("ows-composer-live", live);
      if (!live) this.collapsed = false;
      this.strip?.classList.toggle("is-visible", live);
      this.strip?.classList.toggle("is-collapsed", this.collapsed);
      if (this.strip) setAttr(this.strip, "data-state", live ? state : "off");
      if (this.statusLabel) {
        const labels: Record<LiveState, string> = {
          idle: "idle",
          listening: "listening",
          thinking: "thinking",
          speaking: "speaking",
          interrupted: "interrupted",
          waiting_user: "awaiting reply",
          away: "away",
        };
        setText(this.statusLabel, live ? labels[state] : "off");
      }
      if (this.sessionBadge) {
        const label = this.state.sessionLabel ?? "";
        setText(this.sessionBadge, label);
        this.sessionBadge.hidden = !label;
      }
      const sttChip = this.strip?.querySelector<HTMLElement>('[data-act="stt"]');
      if (sttChip) {
        const mode = this.state.sttMode;
        const engine = this.state.sttEngine;
        const label = mode === "auto" ? `stt:auto` : mode === "url" ? "stt:url" : mode === "browser" ? "stt:web" : `stt:${engine === "server" ? "srv" : "hex"}`;
        setText(sttChip, this.state.sttAvailable ? label : `${label}!`);
        sttChip.classList.toggle("is-on", this.state.sttAvailable && mode !== "browser");
        setAttr(
          sttChip,
          "title",
          this.state.sttAvailable
            ? `STT mode: ${mode} (engine ${engine}) — click to cycle`
            : `STT mode: ${mode} unavailable — click to cycle`,
        );
      }
      const collapseChip = this.strip?.querySelector<HTMLElement>('[data-act="collapse"]');
      if (collapseChip) {
        setText(collapseChip, this.collapsed ? "↓" : "↑");
        collapseChip.classList.toggle("is-on", !this.collapsed);
        setAttr(collapseChip, "title", this.collapsed ? "Expand the stream strip" : "Collapse the stream strip");
      }
      const digestChip = this.strip?.querySelector<HTMLElement>('[data-act="digest"]');
      digestChip?.classList.toggle("is-on", digest);
      const noDelegateChip = this.strip?.querySelector<HTMLButtonElement>('[data-act="no-delegate"]');
      if (noDelegateChip) {
        const pending = Boolean(this.state.noDelegatePending);
        const off = this.state.noDelegate;
        noDelegateChip.classList.toggle("is-on", !pending && off);
        noDelegateChip.classList.toggle("is-pending", pending);
        setAttr(noDelegateChip, "aria-pressed", String(!pending && off));
        setAttr(noDelegateChip, "aria-disabled", String(pending));
        setText(noDelegateChip, pending ? "…" : off ? "context-only" : "delegate");
        setAttr(
          noDelegateChip,
          "title",
          pending ? "Waiting for session state" : off ? "Delegation cancelled: click to re-enable" : "Cancel delegation: answer from context only",
        );
      }
      const langChip = this.strip?.querySelector<HTMLElement>('[data-act="lang"]');
      if (langChip) {
        const lang = this.state.lang;
        setText(langChip, lang === "auto" ? "auto" : lang.split(/[-_]/)[0]);
        setAttr(langChip, "title", lang === "auto" ? "Listening language: automatic (click to fix)" : `Listening language: ${lang} (click to change)`);
        langChip.classList.toggle("is-on", lang !== "auto");
      }
    } finally {
      // Records queued by the writes above are delivered at the next microtask
      // checkpoint, so the flag has to outlive this call by one turn.
      queueMicrotask(() => {
        this.painting = false;
      });
    }
  }

  private describe(): string {
    if (!this.state.connected) return "Live: offline";
    if (!this.state.live && this.state.noDir) return "Live: no directory";
    if (!this.state.live) return "Live";
    return `Live: ${this.state.state} (${this.state.sttEngine})`;
  }

  setLevel(level: number) {
    if (this.levelBar) this.levelBar.style.transform = `scaleY(${Math.max(0.08, Math.min(1, level)).toFixed(3)})`;
  }

  private appendEntry(kind: "heard" | "say" | "inject" | "note", html: string): HTMLElement | undefined {
    if (!this.feed) return undefined;
    const nearBottom = this.feed.scrollHeight - this.feed.scrollTop - this.feed.clientHeight < 28;
    const row = document.createElement("div");
    row.className = `ows-entry ows-entry-${kind}`;
    const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    row.innerHTML = `<span class="ows-time">${time}</span><div class="ows-entry-body">${html}</div>`;
    this.painting = true;
    try {
      this.feed.hidden = false;
      this.feed.appendChild(row);
      while (this.feed.children.length > 60) this.feed.firstElementChild?.remove();
      if (nearBottom) this.feed.scrollTop = this.feed.scrollHeight;
    } finally {
      queueMicrotask(() => {
        this.painting = false;
      });
    }
    return row;
  }

  private clearFeed() {
    if (!this.feed) return;
    this.pendingHeards = [];
    this.injectRow = undefined;
    this.injectCount = undefined;
    if (this.injectTimer) window.clearInterval(this.injectTimer);
    this.injectTimer = undefined;
    this.painting = true;
    try {
      this.feed.innerHTML = "";
      this.feed.hidden = true;
    } finally {
      queueMicrotask(() => {
        this.painting = false;
      });
    }
  }

  private toggleCollapsed() {
    this.collapsed = !this.collapsed;
    if (this.composer) this.mountStripNear(this.composer);
    this.paint();
  }

  showHeard(raw: string, corrected: string, decision: string) {
    if (this.interimLine) this.interimLine.hidden = true;
    const changed = corrected && corrected.toLowerCase() !== raw.toLowerCase();
    const body = changed
      ? `<span class="ows-tag">heard</span> <span class="ows-raw">${escapeHtml(raw)}</span> <span class="ows-arrow">→</span> ${escapeHtml(corrected)} <span class="ows-decision">${escapeHtml(decision)}</span>`
      : `<span class="ows-tag">heard</span> ${escapeHtml(raw)} <span class="ows-decision">${escapeHtml(decision)}</span>`;
    this.pendingHeards = this.pendingHeards.filter((p) => p.row.isConnected);
    if (decision !== "…") {
      const idx = this.pendingHeards.findIndex((p) => p.raw === raw);
      if (idx >= 0) {
        const [match] = this.pendingHeards.splice(idx, 1);
        const slot = match.row.querySelector(".ows-entry-body");
        if (slot) {
          this.painting = true;
          try {
            slot.innerHTML = body;
          } finally {
            queueMicrotask(() => {
              this.painting = false;
            });
          }
        }
        return;
      }
    }
    const row = this.appendEntry("heard", body);
    if (decision === "…" && row) {
      this.pendingHeards.push({ row, raw });
      if (this.pendingHeards.length > 10) this.pendingHeards.shift();
    }
  }

  showInterim(text: string) {
    if (!this.interimLine) return;
    if (!text.trim()) {
      this.interimLine.hidden = true;
      return;
    }
    this.interimLine.hidden = false;
    this.interimLine.innerHTML = `<span class="ows-tag">…</span> <span class="ows-raw">${escapeHtml(text)}</span>`;
  }

  showSaying(text: string | undefined, utteranceId?: string) {
    if (!text) return;
    if (utteranceId) {
      if (this.announcedSayIds.has(utteranceId)) return;
      this.announcedSayIds.add(utteranceId);
      if (this.announcedSayIds.size > 120) {
        this.announcedSayIds.delete(this.announcedSayIds.values().next().value as string);
      }
    }
    this.appendEntry("say", `<span class="ows-tag ows-tag-say">saying</span> ${escapeHtml(text)}`);
  }

  /** Show an injection as ONE ordinary feed row, with cancel + countdown inline. */
  showInject(injectId: string, text: string, mode: "queue" | "interrupt", executeAt: number) {
    if (this.injectTimer) window.clearInterval(this.injectTimer);
    this.injectTimer = undefined;
    this.injectText = text;
    const label = mode === "interrupt" ? "interrupting and sending" : "sending";
    const html = `<span class="ows-tag ows-tag-inject">${label}</span> <span class="ows-inject-text">${escapeHtml(text)}</span><button type="button" class="ows-chip ows-chip-cancel">cancel <span class="ows-count"></span></button>`;
    const body = this.injectRow?.isConnected ? this.injectRow.querySelector<HTMLElement>(".ows-entry-body") : undefined;
    if (body) {
      this.painting = true;
      try {
        body.innerHTML = html;
      } finally {
        queueMicrotask(() => {
          this.painting = false;
        });
      }
    } else {
      this.injectRow = this.appendEntry("inject", html);
    }
    const cancel = this.injectRow?.querySelector<HTMLButtonElement>(".ows-chip-cancel");
    cancel?.addEventListener("click", () => this.callbacks.onCancelInject(injectId));
    this.injectCount = cancel?.querySelector<HTMLElement>(".ows-count") ?? undefined;
    const tick = () => {
      const left = Math.max(0, executeAt - Date.now());
      if (this.injectCount) this.injectCount.textContent = left > 0 ? `${(left / 1000).toFixed(1)}s` : "";
      if (left <= 0 && this.injectTimer) {
        window.clearInterval(this.injectTimer);
        this.injectTimer = undefined;
      }
    };
    tick();
    this.injectTimer = window.setInterval(tick, 100);
  }

  /** Surface a daemon failure as one ordinary feed row so it is never silent. */
  showError(message: string) {
    this.appendEntry("note", `<span class="ows-tag ows-tag-error">error</span> ${escapeHtml(message)}`);
  }

  /** Replace the pending feed row with its final state — never a footer box. */
  hideInject(note?: string) {
    if (this.injectTimer) window.clearInterval(this.injectTimer);
    this.injectTimer = undefined;
    const label = "sent ✓";
    const body = this.injectRow?.isConnected ? this.injectRow.querySelector<HTMLElement>(".ows-entry-body") : undefined;
    if (body) {
      this.painting = true;
      try {
        body.innerHTML = `<span class="ows-tag ows-tag-inject">${label}</span> ${escapeHtml(this.injectText)}`;
      } finally {
        queueMicrotask(() => {
          this.painting = false;
        });
      }
    } else {
      this.appendEntry("note", `<span class="ows-tag ows-tag-inject">${label}</span>`);
    }
    this.injectRow = undefined;
    this.injectCount = undefined;
  }

  destroy() {
    this.observer?.disconnect();
    if (this.resizeHandler) {
      window.removeEventListener("resize", this.resizeHandler);
      window.visualViewport?.removeEventListener("resize", this.resizeHandler);
      window.visualViewport?.removeEventListener("scroll", this.resizeHandler);
      document.removeEventListener("focusin", this.resizeHandler);
      document.removeEventListener("focusout", this.resizeHandler);
    }
    this.resizeHandler = undefined;
    this.attachScheduled = false;
    if (this.injectTimer) window.clearInterval(this.injectTimer);
    this.button?.remove();
    document.querySelector('[data-ows="phone-bar"]')?.remove();
    this.strip?.remove();
    this.composer?.classList.remove("ows-composer-live");
    document.getElementById(STYLE_ID)?.remove();
  }
}

function isPhoneViewport(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse), (max-width: 640px)").matches;
}

function isRuneOverlayOpen(): boolean {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  for (const d of dialogs) {
    const r = d.getBoundingClientRect();
    if (r.width > 120 && r.height > 120) return true;
  }
  return false;
}

/**
 * Measure the blank middle band of Rune Web's native phone touch bar
 * (`+ / @ !  [gap]  Send`). Language-agnostic: uses only geometry inside
 * `[data-rune-a11y]` below the composer rect.
 */
function measureRuneTouchGap(compRect: DOMRect): { left: number; right: number; avail: number; centerY: number; height: number } | null {
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  const a11yButtons = [...document.querySelectorAll<HTMLElement>('[data-rune-a11y] button, [data-rune-a11y] [role="button"]')];
  const barBtns: DOMRect[] = [];
  for (const el of a11yButtons) {
    const r = el.getBoundingClientRect();
    if (r.width >= 32 && r.height >= 36 && r.top >= compRect.bottom - 2 && r.bottom <= vh + 2) {
      barBtns.push(r);
    }
  }
  if (barBtns.length === 0) return null;
  const mid = vw * 0.6;
  const leftBtns = barBtns.filter((r) => r.left + r.width / 2 < mid);
  const rightBtns = barBtns.filter((r) => r.left + r.width / 2 >= mid);
  if (rightBtns.length === 0) return null;
  const left = leftBtns.length ? Math.max(...leftBtns.map((r) => r.right)) + PHONE_GAP : 8;
  const right = Math.min(...rightBtns.map((r) => r.left)) - PHONE_GAP;
  const top = Math.min(...barBtns.map((r) => r.top));
  const bottom = Math.max(...barBtns.map((r) => r.bottom));
  const height = Math.max(36, bottom - top);
  return { left, right, avail: right - left, centerY: (top + bottom) / 2, height };
}

function isVisibleElement(el: Element | null | undefined): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  const style = getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function resolveVisibleMount(composer: HTMLElement | null): { actions: HTMLElement; anchor: Element | null; mobile: boolean } | null {
  const submits = [...document.querySelectorAll<HTMLElement>('[data-action="composer-submit"]')].filter(isVisibleElement);
  for (const submit of submits) {
    const desktopSlot = submit.closest<HTMLElement>('[data-slot="composer-actions"]');
    if (desktopSlot && isVisibleElement(desktopSlot)) {
      let anchor: HTMLElement = submit;
      while (anchor.parentElement && anchor.parentElement !== desktopSlot) anchor = anchor.parentElement;
      return { actions: desktopSlot, anchor, mobile: false };
    }
    const parent = submit.parentElement;
    if (!parent) continue;
    const alt = parent.querySelector('[data-action="composer-alternate-delivery"]');
    return {
      actions: parent,
      anchor: alt && isVisibleElement(alt) ? alt : submit,
      mobile: true,
    };
  }
  if (!composer) return null;
  const actions =
    composer.querySelector<HTMLElement>('[data-slot="composer-actions"]') ??
    composer.querySelector<HTMLElement>('[data-action="prompt-attach"]')?.parentElement ??
    composer.querySelector<HTMLElement>('[data-component="prompt-agent-control"]')?.parentElement ??
    composer;
  if (!isVisibleElement(actions)) return null;
  return { actions, anchor: actions.querySelector('[data-action="composer-submit"]'), mobile: false };
}

/**
 * Is this node part of the cockpit's own UI? Tested by capability rather than
 * by `instanceof`, which fails across realms and would silently let every
 * mutation through.
 */
export function isOurs(node: unknown): boolean {
  let current = node as { hasAttribute?: (n: string) => boolean; closest?: (s: string) => unknown; parentNode?: unknown } | null;
  for (let depth = 0; current && depth < 12; depth++) {
    if (typeof current.hasAttribute === "function" && current.hasAttribute("data-opencode-stream")) return true;
    if (typeof current.closest === "function" && current.closest("[data-opencode-stream]")) return true;
    current = (current.parentNode ?? null) as typeof current;
  }
  return false;
}

/** Write an attribute only when it differs: an identical write still mutates. */
export function setAttr(element: Element, name: string, value: string) {
  if (element.getAttribute(name) === value) return;
  element.setAttribute(name, value);
}

/** Same idea for text: assigning textContent replaces every child node. */
export function setText(element: Element, value: string) {
  if (element.textContent === value) return;
  element.textContent = value;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = `
    .ows-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

    .ows-button, .ows-mute {
      display: inline-flex; align-items: center; justify-content: center;
      flex: 0 0 auto; width: 28px; height: 28px; padding: 5px;
      background: transparent; border: 1px solid transparent; border-radius: 6px;
      cursor: pointer; color: var(--v2-text-text-muted, currentColor); opacity: .78;
      -webkit-tap-highlight-color: transparent;
      transition: color .16s ease, background .16s ease, border-color .16s ease, box-shadow .16s ease;
    }
    .ows-mute.is-idle { opacity: .35; pointer-events: none; }
    [data-ows="bar"] {
      position: absolute; top: 53px; height: 28px;
      display: flex; align-items: center; gap: 4px;
      pointer-events: auto; z-index: 5; color: #a1a1aa;
    }
    [data-ows="phone-bar"] {
      position: fixed; z-index: 20;
      display: flex; align-items: center; justify-content: center;
      pointer-events: auto; color: var(--v2-text-text-muted, #a1a1aa);
      box-sizing: border-box;
    }
    [data-ows="phone-bar"] .ows-mute { display: none; }
    [data-ows="phone-bar"] .ows-button[data-ows-mobile="1"] {
      width: 34px; height: 36px; padding: 4px; border-radius: 8px;
    }
    [data-ows="phone-bar"][data-ows-mode="pill"] {
      background: var(--v2-background-bg-layer-01, rgba(24, 24, 27, 0.92));
      border: 1px solid var(--v2-border-border-muted, rgba(128, 128, 128, 0.24));
      border-radius: 10px;
      box-shadow: var(--v2-elevation-raised, 0 4px 12px rgba(0, 0, 0, 0.24));
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      padding: 2px;
    }
    [data-ows="phone-bar"][data-ows-mode="pill"] .ows-button[data-ows-mobile="1"] {
      width: 32px; height: 28px; padding: 4px; border-radius: 7px;
    }
    .ows-chip-mute { order: 0; }
    .ows-strip.ows-strip-docked.ows-strip-above-pill {
      bottom: calc(100% + 46px);
    }
    .ows-button:hover, .ows-mute:hover { opacity: 1; color: var(--v2-text-text-base, currentColor); background: rgba(128, 128, 128, .14); }
    .ows-button:focus-visible, .ows-mute:focus-visible { outline: 2px solid #0ea5b7; outline-offset: 1px; opacity: 1; }
    .ows-mute.is-muted { opacity: .9; color: #f59e0b; background: rgba(245,158,11,.12); border-color: rgba(245,158,11,.35); }
    .ows-button.is-offline { opacity: .3; cursor: not-allowed; }
    .ows-button.is-nodir { opacity: .38; }
    .ows-button.is-nodir:hover { opacity: .65; }

    .ows-waves { display: flex; align-items: center; gap: 2px; height: 14px; }
    .ows-waves i { width: 2.5px; height: 5px; border-radius: 2px; background: currentColor; display: block; }
    .ows-button.is-live { opacity: 1; }

    .ows-button[data-state="listening"] { color: #0ea5b7; background: rgba(14,165,183,.12); border-color: rgba(14,165,183,.35); }
    .ows-button[data-state="listening"] .ows-waves i { animation: ows-listen 1.1s ease-in-out infinite alternate; }
    .ows-button[data-state="thinking"] { color: #d97706; background: rgba(217,119,6,.12); border-color: rgba(217,119,6,.32); }
    .ows-button[data-state="thinking"] .ows-waves i { animation: ows-think 1.6s ease-in-out infinite; }
    .ows-button[data-state="speaking"] { color: #7c3aed; background: rgba(124,58,237,.16); border-color: rgba(124,58,237,.4); }
    .ows-button[data-state="speaking"] .ows-waves i { animation: ows-speak .55s ease-in-out infinite alternate; }
    .ows-button[data-state="interrupted"] { color: #0ea5b7; background: rgba(14,165,183,.22); border-color: rgba(14,165,183,.5); }
    .ows-button[data-state="waiting_user"] { color: #dc2626; background: rgba(220,38,38,.14); border-color: rgba(220,38,38,.42); }
    .ows-button[data-state="waiting_user"] .ows-waves i { animation: ows-wait 1s steps(2, end) infinite; }

    .ows-waves i:nth-child(1) { animation-delay: 0s; }
    .ows-waves i:nth-child(2) { animation-delay: .12s; }
    .ows-waves i:nth-child(3) { animation-delay: .24s; }
    .ows-waves i:nth-child(4) { animation-delay: .36s; }

    @keyframes ows-listen { from { height: 4px; opacity: .55; } to { height: 13px; opacity: 1; } }
    @keyframes ows-speak { from { height: 3px; } to { height: 16px; } }
    @keyframes ows-think { 0%,100% { height: 5px; opacity: .5; } 50% { height: 9px; opacity: 1; } }
    @keyframes ows-wait { 0%,100% { opacity: 1; } 50% { opacity: .25; } }

    .ows-button[data-ows-mobile="1"], .ows-mute[data-ows-mobile="1"] {
      width: 40px; height: 40px; padding: 8px; border-radius: 8px;
    }
    .ows-composer-live { box-shadow: 0 0 0 1px var(--v2-border-border-focus, rgba(14,165,183,.55)) !important; }

    .ows-strip {
      position: fixed; left: 50%; bottom: 12px; transform: translateX(-50%) translateY(140%);
      z-index: 2147483000; max-width: min(760px, calc(100vw - 24px)); width: max-content;
      background: var(--v2-background-bg-layer-01, var(--v2-background-bg-base, Canvas));
      color: var(--v2-text-text-base, CanvasText);
      border: 1px solid var(--v2-border-border-base, var(--v2-border-border-muted, rgba(128,128,128,.22)));
      border-radius: 12px;
      box-shadow: var(--v2-elevation-raised, var(--v2-elevation-floating, 0 8px 24px rgba(0,0,0,.18)));
      opacity: 0; pointer-events: none;
      transition: transform .22s cubic-bezier(.2,.9,.3,1), opacity .18s ease;
      font: 400 12.5px/1.4 var(--font-family-text, ui-sans-serif, system-ui, sans-serif);
    }
    .ows-strip.ows-strip-docked {
      position: fixed; left: 0; right: 0; bottom: 100px;
      width: auto; max-width: none; transform: translateY(8px); z-index: 2147483000;
    }
    .ows-strip.is-visible { transform: translateX(-50%) translateY(0); opacity: 1; pointer-events: auto; }
    .ows-strip.ows-strip-docked.is-visible { transform: translateY(0); }
    .ows-strip.is-collapsed { width: max-content; max-width: 100%; }
    .ows-strip.ows-strip-docked.is-collapsed { right: auto; width: max-content; max-width: 100%; }
    .ows-strip.is-collapsed .ows-feed, .ows-strip.is-collapsed .ows-live-footer { display: none; }
    .ows-strip.is-collapsed .ows-header { border-bottom: 0; }
    .ows-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px;
      flex-wrap: nowrap; border-bottom: 1px solid var(--v2-border-border-muted, rgba(128,128,128,.16)); }
    .ows-header-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 0 0 auto; order: 0; }
    .ows-status-dot { width: 7px; height: 7px; border-radius: 999px; background: #0ea5b7; flex: 0 0 auto; }
    .ows-strip[data-state="speaking"] .ows-status-dot { background: #7c3aed; }
    .ows-strip[data-state="thinking"] .ows-status-dot { background: #d97706; }
    .ows-strip[data-state="waiting_user"] .ows-status-dot { background: #dc2626; }
    .ows-status-label { font-size: 11px; font-weight: 500; color: var(--v2-text-text-muted, inherit); white-space: nowrap; }
    .ows-session-badge { font-size: 10px; font-family: ui-monospace, monospace; padding: 1px 5px; border-radius: 8px; background: var(--v2-surface-raised, rgba(127,127,127,.15)); color: var(--v2-text-text-muted, inherit); white-space: nowrap; }
    .ows-session-badge[hidden] { display: none; }
    .ows-feed { max-height: 120px; overflow-y: auto; overscroll-behavior: contain; touch-action: pan-y; -webkit-overflow-scrolling: touch; padding: 4px 8px; display: grid; gap: 3px;
      scrollbar-width: thin; }
    .ows-feed[hidden] { display: none; }
    .ows-entry { display: flex; align-items: baseline; gap: 6px; font-size: 11.5px; line-height: 1.35; }
    .ows-time { font-family: var(--font-family-mono, ui-monospace, monospace); font-size: 10px; opacity: .5; flex: 0 0 auto; }
    .ows-entry-body { min-width: 0; flex: 1 1 auto; overflow-wrap: anywhere; }
    .ows-live-footer { display: grid; gap: 4px; padding: 0 10px; }
    .ows-live-footer:has(> :not([hidden])) { padding: 6px 10px; border-top: 1px solid var(--v2-border-border-muted, rgba(128,128,128,.14)); }
    .ows-interim { margin: 0; font-size: 12px; overflow-wrap: anywhere; }
    .ows-meter { width: 4px; height: 18px; border-radius: 2px; background: var(--v2-background-bg-layer-03, rgba(128,128,128,.16)); overflow: hidden; flex: 0 0 auto; }
    .ows-meter-fill { display: block; width: 100%; height: 100%; background: var(--v2-icon-icon-accent, #0ea5b7); transform-origin: bottom; transform: scaleY(.08); transition: transform .08s linear; }

    .ows-tag { display: inline-block; font-size: 10px; font-weight: 500; letter-spacing: .06em; text-transform: uppercase;
      padding: 1px 6px; border-radius: 6px; margin-right: 6px; vertical-align: 1px;
      background: var(--v2-background-bg-layer-02, rgba(128,128,128,.14)); color: var(--v2-text-text-muted, inherit); }
    .ows-tag-say { background: rgba(124,58,237,.16); color: #a78bfa; }
    .ows-tag-inject { background: rgba(14,165,183,.16); color: #22d3ee; }
    .ows-tag-error { background: rgba(239,68,68,.16); color: #fca5a5; }
    .ows-raw { color: var(--v2-text-text-muted, inherit); opacity: .7; text-decoration: line-through dotted; }
    .ows-arrow { color: var(--v2-text-text-muted, inherit); opacity: .65; margin: 0 3px; }
    .ows-decision { color: var(--v2-text-text-muted, inherit); opacity: .72; font-size: 11px; margin-left: 6px; font-family: var(--font-family-mono, ui-monospace, monospace); }
    .ows-entry-inject .ows-entry-body { display: flex; flex-wrap: wrap; align-items: baseline; gap: 5px; }
    .ows-inject-text { font-weight: 500; min-width: 0; }
    .ows-chip-cancel { margin-left: auto; }

    .ows-actions { display: flex; flex: 1 1 auto; flex-wrap: nowrap; gap: 6px; align-items: center; justify-content: flex-end; min-width: 0; overflow-x: auto; scrollbar-width: none; }
    .ows-actions::-webkit-scrollbar { display: none; }
    .ows-actions > * { flex: 0 0 auto; }
    .ows-chip-mute, .ows-chip-mic { display: inline-flex; align-items: center; justify-content: center; padding: 2px 5px; }
    .ows-chip-mute svg, .ows-chip-mic svg { width: 14px; height: 14px; }
    .ows-chip-stt { order: 3; }
    .ows-chip-lang { order: 4; }
    [data-act="digest"] { order: 5; }
    [data-act="no-delegate"] { order: 6; }
    [data-act="stop"] { order: 7; }
    [data-act="clear"] { order: 8; }
    .ows-chip-expand { flex: 0 0 auto; }
    .ows-chip { font: inherit; font-size: 11px; padding: 2px 7px; border-radius: 7px; cursor: pointer;
      background: var(--v2-background-bg-layer-02, transparent); color: var(--v2-text-text-muted, inherit);
      border: 1px solid var(--v2-border-border-muted, rgba(128,128,128,.22));
      transition: background .14s ease, color .14s ease, border-color .14s ease; }
    .ows-chip:hover { color: var(--v2-text-text-base, inherit); background: var(--v2-background-bg-layer-03, rgba(128,128,128,.12)); }
    .ows-chip.is-on { color: var(--v2-text-text-base, inherit); background: var(--v2-background-bg-layer-03, rgba(14,165,183,.14)); border-color: var(--v2-border-border-strong, rgba(14,165,183,.45)); }
    .ows-chip-stop:hover { border-color: rgba(220,38,38,.55); color: #dc2626; }
    .ows-chip-lang, .ows-chip-stt { font-family: var(--font-family-mono, ui-monospace, monospace); letter-spacing: .03em; }
    .ows-chip-cancel { border-color: rgba(220,38,38,.45); }
    .ows-chip[aria-disabled="true"] { opacity: .55; cursor: default; }

    @media (pointer: coarse), (max-width: 640px) {
      .ows-strip { left: 8px; right: 8px; transform: translateY(140%); width: auto; max-width: none; }
      .ows-strip.ows-strip-docked { left: 8px; right: 8px; bottom: calc(100% + 6px); }
      .ows-strip.is-visible { transform: translateY(0); }
      .ows-header { flex-wrap: nowrap; gap: 6px; padding: 6px 8px; }
      .ows-chip { touch-action: manipulation; }
      .ows-chip-expand { min-width: 32px; min-height: 30px; display: inline-flex; align-items: center; justify-content: center; }
      .ows-actions { flex: 1 1 auto; min-width: 0; justify-content: flex-start; overflow-x: auto; touch-action: pan-x; -webkit-overflow-scrolling: touch; scrollbar-width: none; }
      .ows-strip.is-collapsed { left: 8px; right: 8px; width: auto; max-width: none; }
      .ows-feed { max-height: 72px; }
    }
    @media (prefers-reduced-motion: reduce) {
      .ows-strip { transition: opacity .2s ease; }
      .ows-waves i { animation: none !important; }
    }`;
  document.head.appendChild(style);
}
