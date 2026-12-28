import { getCurrentStage, type GameMode, type SimState } from "./sim.js";

export interface HudCallbacks {
  onPrimaryAction: () => void;
  onSecondaryAction: () => void;
  onToggleMute: () => void;
  onTogglePause: () => void;
  onRestart: () => void;
  onTouchDir: (dir: "up" | "down" | "left" | "right", pressed: boolean) => void;
  onTouchJump: (pressed: boolean) => void;
}

export class HudController {
  private readonly stageEl: HTMLElement;
  private readonly shardsEl: HTMLElement;
  private readonly scoreEl: HTMLElement;
  private readonly timerEl: HTMLElement;
  private readonly muteBtn: HTMLButtonElement;
  private readonly pauseBtn: HTMLButtonElement;
  private readonly restartBtn: HTMLButtonElement;
  private readonly toastEl: HTMLElement;
  private readonly overlayEl: HTMLElement;
  private readonly badgeEl: HTMLElement;
  private readonly titleEl: HTMLElement;
  private readonly subtitleEl: HTMLElement;
  private readonly statsEl: HTMLElement;
  private readonly statScoreEl: HTMLElement;
  private readonly statShardsEl: HTMLElement;
  private readonly statTimeEl: HTMLElement;
  private readonly primaryBtn: HTMLButtonElement;
  private readonly secondaryBtn: HTMLButtonElement;
  private readonly keysEl: HTMLElement;
  private readonly touchControlsEl: HTMLElement;

  private lastMode: GameMode | null = null;
  private lastStageText: string | null = null;
  private lastShardsText: string | null = null;
  private lastScoreText: string | null = null;
  private lastTimerText: string | null = null;
  private lastMuteText: string | null = null;
  private lastPauseText: string | null = null;
  private lastTouchActive: boolean | null = null;
  private lastStatScoreText: string | null = null;
  private lastStatShardsText: string | null = null;
  private lastStatTimeText: string | null = null;
  private toastTimeout: number | null = null;
  private readonly cleanups: Array<() => void> = [];
  private disposed = false;

  constructor(private readonly callbacks: HudCallbacks) {
    this.stageEl = this.mustGet("hud-stage");
    this.shardsEl = this.mustGet("hud-shards");
    this.scoreEl = this.mustGet("hud-score");
    this.timerEl = this.mustGet("hud-timer");
    this.muteBtn = this.mustGet("btn-mute") as HTMLButtonElement;
    this.pauseBtn = this.mustGet("btn-pause") as HTMLButtonElement;
    this.restartBtn = this.mustGet("btn-restart") as HTMLButtonElement;
    this.toastEl = this.mustGet("hud-toast");
    this.overlayEl = this.mustGet("overlay");
    this.badgeEl = this.mustGet("overlay-badge");
    this.titleEl = this.mustGet("overlay-title");
    this.subtitleEl = this.mustGet("overlay-subtitle");
    this.statsEl = this.mustGet("overlay-stats");
    this.statScoreEl = this.mustGet("stat-score");
    this.statShardsEl = this.mustGet("stat-shards");
    this.statTimeEl = this.mustGet("stat-time");
    this.primaryBtn = this.mustGet("btn-primary") as HTMLButtonElement;
    this.secondaryBtn = this.mustGet("btn-secondary") as HTMLButtonElement;
    this.keysEl = this.mustGet("overlay-keys");
    this.touchControlsEl = this.mustGet("touch-controls");

    this.bindEvents();
  }

  private mustGet(id: string): HTMLElement {
    const el = document.getElementById(id);
    if (!el) {
      throw new Error(`Missing required HUD element #${id}`);
    }
    return el;
  }

  private listen<K extends keyof HTMLElementEventMap>(
    el: HTMLElement,
    type: K,
    handler: (event: HTMLElementEventMap[K]) => void
  ): void {
    el.addEventListener(type, handler as EventListener);
    this.cleanups.push(() => el.removeEventListener(type, handler as EventListener));
  }

  private bindEvents(): void {
    this.listen(this.primaryBtn, "click", (e) => {
      e.stopPropagation();
      this.callbacks.onPrimaryAction();
    });

    this.listen(this.secondaryBtn, "click", (e) => {
      e.stopPropagation();
      this.callbacks.onSecondaryAction();
    });

    this.listen(this.overlayEl, "click", () => {
      // Clicking anywhere on the start/stage-clear/victory overlay (including the center card) starts immediately
      if (this.lastMode !== "paused") {
        this.callbacks.onPrimaryAction();
      }
    });

    this.listen(this.muteBtn, "click", () => this.callbacks.onToggleMute());
    this.listen(this.pauseBtn, "click", () => this.callbacks.onTogglePause());
    this.listen(this.restartBtn, "click", () => this.callbacks.onRestart());

    const dirButtons = this.touchControlsEl.querySelectorAll<HTMLButtonElement>("[data-dir]");
    dirButtons.forEach((btn) => {
      const dir = btn.dataset.dir as "up" | "down" | "left" | "right";
      const press = (e: PointerEvent) => {
        e.preventDefault();
        btn.classList.add("active");
        this.callbacks.onTouchDir(dir, true);
      };
      const release = (e: PointerEvent) => {
        e.preventDefault();
        btn.classList.remove("active");
        this.callbacks.onTouchDir(dir, false);
      };
      this.listen(btn, "pointerdown", press);
      this.listen(btn, "pointerup", release);
      this.listen(btn, "pointercancel", release);
      this.listen(btn, "pointerleave", release);
    });

    const jumpBtn = this.mustGet("touch-jump");
    const jumpDown = (e: PointerEvent) => {
      e.preventDefault();
      jumpBtn.classList.add("active");
      this.callbacks.onTouchJump(true);
    };
    const jumpUp = (e: PointerEvent) => {
      e.preventDefault();
      jumpBtn.classList.remove("active");
      this.callbacks.onTouchJump(false);
    };
    this.listen(jumpBtn, "pointerdown", jumpDown);
    this.listen(jumpBtn, "pointerup", jumpUp);
    this.listen(jumpBtn, "pointercancel", jumpUp);
    this.listen(jumpBtn, "pointerleave", jumpUp);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.toastTimeout !== null) {
      window.clearTimeout(this.toastTimeout);
      this.toastTimeout = null;
    }
    for (const cleanup of this.cleanups) {
      cleanup();
    }
    this.cleanups.length = 0;
  }

  public showToast(message: string): void {
    if (this.disposed) return;
    this.toastEl.textContent = message;
    this.toastEl.classList.add("visible");
    if (this.toastTimeout !== null) {
      window.clearTimeout(this.toastTimeout);
    }
    this.toastTimeout = window.setTimeout(() => {
      this.toastEl.classList.remove("visible");
      this.toastTimeout = null;
    }, 1600);
  }

  public sync(state: SimState, muted: boolean): void {
    if (this.disposed) return;
    const stage = getCurrentStage(state);

    const stageText = `${state.stageIndex + 1}/${state.stages.length} · ${stage.name}`;
    if (stageText !== this.lastStageText) {
      this.lastStageText = stageText;
      this.stageEl.textContent = stageText;
    }

    const shardsText = `${state.collectedShardIds.length}/${stage.shards.length}`;
    if (shardsText !== this.lastShardsText) {
      this.lastShardsText = shardsText;
      this.shardsEl.textContent = shardsText;
    }

    const scoreText = `${state.score}`;
    if (scoreText !== this.lastScoreText) {
      this.lastScoreText = scoreText;
      this.scoreEl.textContent = scoreText;
    }

    const timerText = `${state.stageTime.toFixed(1)}s`;
    if (timerText !== this.lastTimerText) {
      this.lastTimerText = timerText;
      this.timerEl.textContent = timerText;
    }

    const muteText = muted ? "Sound: Off" : "Sound: On";
    if (muteText !== this.lastMuteText) {
      this.lastMuteText = muteText;
      this.muteBtn.textContent = muteText;
    }

    const pauseText = state.mode === "paused" ? "Resume" : "Pause";
    if (pauseText !== this.lastPauseText) {
      this.lastPauseText = pauseText;
      this.pauseBtn.textContent = pauseText;
    }

    const touchActive = state.mode === "playing";
    if (touchActive !== this.lastTouchActive) {
      this.lastTouchActive = touchActive;
      this.touchControlsEl.classList.toggle("active-mode", touchActive);
    }

    if (state.mode !== this.lastMode) {
      this.lastMode = state.mode;
      this.updateOverlay(state);
    } else if (state.mode === "stage_clear" || state.mode === "victory") {
      this.syncOverlayStats(state);
    }
  }

  private syncOverlayStats(state: SimState): void {
    const stage = getCurrentStage(state);

    const statScoreText = `${state.score}`;
    if (statScoreText !== this.lastStatScoreText) {
      this.lastStatScoreText = statScoreText;
      this.statScoreEl.textContent = statScoreText;
    }

    let statShardsText: string;
    if (state.mode === "victory") {
      let totalAvailable = 0;
      for (const s of state.stages) {
        totalAvailable += s.shards.length;
      }
      statShardsText = `${state.totalShardsCollected}/${totalAvailable}`;
    } else {
      statShardsText = `${state.collectedShardIds.length}/${stage.shards.length}`;
    }
    if (statShardsText !== this.lastStatShardsText) {
      this.lastStatShardsText = statShardsText;
      this.statShardsEl.textContent = statShardsText;
    }

    const statTimeText = `${(state.mode === "victory" ? state.totalTime : state.stageTime).toFixed(1)}s`;
    if (statTimeText !== this.lastStatTimeText) {
      this.lastStatTimeText = statTimeText;
      this.statTimeEl.textContent = statTimeText;
    }
  }

  private updateOverlay(state: SimState): void {
    const stage = getCurrentStage(state);

    if (state.mode === "playing") {
      this.overlayEl.classList.add("hidden");
      return;
    }

    this.overlayEl.classList.remove("hidden");

    if (state.mode === "title") {
      this.badgeEl.textContent = "3D Sky Platformer";
      this.titleEl.textContent = state.config.name;
      this.subtitleEl.textContent = state.config.tagline;
      this.statsEl.style.display = "none";
      this.primaryBtn.textContent = "Play";
      this.secondaryBtn.style.display = "none";
      this.keysEl.style.display = "flex";
    } else if (state.mode === "paused") {
      this.badgeEl.textContent = `Stage ${state.stageIndex + 1}/${state.stages.length}`;
      this.titleEl.textContent = "Paused";
      this.subtitleEl.textContent = stage.name;
      this.statsEl.style.display = "grid";
      this.syncOverlayStats(state);
      this.primaryBtn.textContent = "Resume";
      this.secondaryBtn.textContent = "Restart Stage";
      this.secondaryBtn.style.display = "inline-flex";
      this.keysEl.style.display = "flex";
    } else if (state.mode === "stage_clear") {
      const bonus = state.lastStageBonus + state.lastTimeBonus;
      this.badgeEl.textContent = `Stage ${state.stageIndex + 1} Cleared`;
      this.titleEl.textContent = stage.name;
      this.subtitleEl.textContent = `+${bonus} pts (+${state.lastStageBonus} clear, +${state.lastTimeBonus} speed bonus). Advancing automatically...`;
      this.statsEl.style.display = "grid";
      this.syncOverlayStats(state);
      this.primaryBtn.textContent = "Next Stage";
      this.secondaryBtn.style.display = "none";
      this.keysEl.style.display = "none";
    } else if (state.mode === "victory") {
      this.badgeEl.textContent = "Archipelago Conquered";
      this.titleEl.textContent = "Sky Crown Clear!";
      this.subtitleEl.textContent = `You leaped through all ${state.stages.length} sunlit sky stages with ${state.falls} fall${state.falls === 1 ? "" : "s"}.`;
      this.statsEl.style.display = "grid";
      this.syncOverlayStats(state);
      this.primaryBtn.textContent = "Play Again";
      this.secondaryBtn.style.display = "none";
      this.keysEl.style.display = "none";
    }
  }
}
