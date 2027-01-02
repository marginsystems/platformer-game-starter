import type { SimEventType } from "./sim.js";

const STORAGE_KEY = "rainline.audio";

interface StoredAudioPrefs {
  volume?: number;
  muted?: boolean;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private muted = false;
  private volume = 0.8;
  private shardCombo = 0;
  private disposed = false;

  constructor() {
    this.loadInitialPrefs();
  }

  private loadInitialPrefs(): void {
    let urlMuted = false;
    try {
      const params = new URLSearchParams(window.location.search);
      const muteParam = params.get("mute");
      if (muteParam === "1" || muteParam === "true") {
        urlMuted = true;
      }
    } catch {
      // Ignore non-browser environments
    }

    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as StoredAudioPrefs;
        if (typeof parsed.volume === "number" && Number.isFinite(parsed.volume)) {
          this.volume = Math.max(0, Math.min(1, parsed.volume));
        }
        if (typeof parsed.muted === "boolean") {
          this.muted = parsed.muted;
        }
      }
    } catch {
      // Ignore blocked storage
    }

    if (urlMuted) {
      this.muted = true;
    }
  }

  private persist(): void {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ volume: this.volume, muted: this.muted })
      );
    } catch {
      // Ignore storage errors
    }
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(nextMuted: boolean): void {
    this.muted = nextMuted;
    this.persist();
    if (nextMuted) {
      this.suspend();
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    if (!this.muted) {
      this.unlock();
    }
    return this.muted;
  }

  public suspend(): void {
    if (this.disposed || !this.ctx) return;
    if (this.ctx.state === "running") {
      this.ctx.suspend().catch(() => {});
    }
  }

  public resume(): void {
    if (this.disposed || this.muted || !this.ctx) return;
    const state = this.ctx.state as string;
    if (state === "suspended" || state === "interrupted") {
      this.ctx.resume().catch(() => {});
    }
  }

  public unlock(): void {
    if (this.disposed || this.muted) return;
    if (!this.ctx) {
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return;
      this.ctx = new AudioCtor();
    }
    const state = this.ctx.state as string;
    if (state === "suspended" || state === "interrupted") {
      this.ctx.resume().catch(() => {});
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) {
      try {
        if (ctx.state !== "closed") {
          void ctx.close().catch(() => {});
        }
      } catch {
        // Ignore close errors during teardown
      }
    }
  }

  public play(event: SimEventType): void {
    if (this.disposed || this.muted || this.volume <= 0) return;
    this.unlock();
    const ctx = this.ctx;
    if (!ctx || ctx.state !== "running") return;

    const now = ctx.currentTime;
    const gainScale = this.volume * 0.22;

    switch (event) {
      case "jump":
        this.tone(ctx, "triangle", 300, 560, now, 0.12, gainScale * 0.85);
        break;
      case "double_jump":
        this.tone(ctx, "sine", 460, 820, now, 0.13, gainScale * 0.9);
        this.tone(ctx, "triangle", 640, 1020, now + 0.04, 0.1, gainScale * 0.55);
        break;
      case "land":
        this.tone(ctx, "sine", 135, 72, now, 0.08, gainScale * 0.6);
        break;
      case "shard": {
        const pentatonic = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];
        const baseFreq = pentatonic[this.shardCombo % pentatonic.length];
        this.shardCombo += 1;
        this.tone(ctx, "sine", baseFreq, baseFreq * 1.25, now, 0.16, gainScale);
        this.tone(ctx, "triangle", baseFreq * 1.5, baseFreq * 2.0, now + 0.05, 0.16, gainScale * 0.6);
        break;
      }
      case "jump_pad":
        this.tone(ctx, "sine", 240, 960, now, 0.24, gainScale * 1.05);
        this.tone(ctx, "triangle", 360, 1180, now + 0.03, 0.2, gainScale * 0.55);
        break;
      case "checkpoint":
        this.tone(ctx, "triangle", 440, 440, now, 0.14, gainScale * 0.8);
        this.tone(ctx, "triangle", 554.37, 554.37, now + 0.08, 0.14, gainScale * 0.8);
        this.tone(ctx, "triangle", 659.25, 659.25, now + 0.16, 0.22, gainScale * 0.9);
        break;
      case "respawn":
        this.shardCombo = 0;
        this.tone(ctx, "sine", 360, 170, now, 0.22, gainScale * 0.75);
        break;
      case "stage_clear":
      case "victory": {
        this.shardCombo = 0;
        const notes = event === "victory" ? [523.25, 659.25, 783.99, 1046.5, 1318.5] : [523.25, 659.25, 783.99, 1046.5];
        notes.forEach((freq, idx) => {
          this.tone(ctx, "triangle", freq, freq * 1.02, now + idx * 0.08, 0.24, gainScale * 0.9);
        });
        break;
      }
    }
  }

  private tone(
    ctx: AudioContext,
    type: OscillatorType,
    freqStart: number,
    freqEnd: number,
    startTime: number,
    duration: number,
    peakGain: number
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, startTime);
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), startTime + duration);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.onended = () => {
      osc.onended = null;
      try {
        osc.disconnect();
      } catch {
        // Ignore already-disconnected node
      }
      try {
        gain.disconnect();
      } catch {
        // Ignore already-disconnected node
      }
    };
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + duration + 0.02);
  }
}
