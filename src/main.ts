import rawGameConfig from "../game.json";
import { AudioEngine } from "./audio.js";
import { parseConfig } from "./config.js";
import { HudController } from "./hud.js";
import { FrameLifecycleController } from "./lifecycle.js";
import { SkyhopScene } from "./scene.js";
import {
  advanceToNextStage,
  createInitialState,
  getCurrentStage,
  resetFullRun,
  restartStage,
  startGame,
  stepSim,
  togglePause,
  type InputState
} from "./sim.js";

declare global {
  interface Window {
    OWA?: {
      score?: (value: number, meta?: { unit?: string; board?: string }) => void;
    };
    __GAME_DEBUG__?: Readonly<Record<string, unknown>>;
  }
}

const PREVENT_DEFAULT_CODES = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Space"
]);

function main(): void {
  const canvas = document.getElementById("game-canvas") as HTMLCanvasElement | null;
  if (!canvas) {
    throw new Error("Missing #game-canvas element");
  }

  const config = parseConfig(rawGameConfig);
  document.title = config.name;
  document.documentElement.style.setProperty("--accent", config.accentColor);

  const state = createInitialState(config);
  const audio = new AudioEngine();
  const scene = new SkyhopScene(canvas, config);

  const heldCodes = new Set<string>();
  const touchDirs = { up: false, down: false, left: false, right: false };
  let touchJumpHeld = false;
  let jumpQueued = false;
  let lastReportedScore = 0;
  let smoothedFps = 60;

  const reportScore = (force = false) => {
    if (state.score > lastReportedScore || (force && state.score > 0)) {
      lastReportedScore = state.score;
      window.OWA?.score?.(state.score, { unit: "pts", board: "high-score" });
    }
  };

  const handleRestartStage = (showToast: boolean) => {
    audio.unlock();
    restartStage(state);
    lastReportedScore = state.score;
    if (showToast) {
      hud.showToast("Stage Restarted");
    }
    hud.sync(state, audio.isMuted());
  };

  const handlePrimaryAction = () => {
    audio.unlock();
    if (state.mode === "victory") {
      resetFullRun(state, "playing");
      lastReportedScore = state.score;
    } else if (state.mode === "stage_clear") {
      advanceToNextStage(state);
    } else {
      startGame(state);
    }
    hud.sync(state, audio.isMuted());
  };

  const handleSecondaryAction = () => {
    handleRestartStage(false);
  };

  const hud = new HudController({
    onPrimaryAction: handlePrimaryAction,
    onSecondaryAction: handleSecondaryAction,
    onToggleMute: () => {
      const muted = audio.toggleMute();
      hud.showToast(muted ? "Audio Muted" : "Audio Enabled");
      hud.sync(state, muted);
    },
    onTogglePause: () => {
      togglePause(state);
      hud.sync(state, audio.isMuted());
    },
    onRestart: () => {
      handleRestartStage(true);
    },
    onTouchDir: (dir, pressed) => {
      if (pressed) {
        audio.unlock();
      }
      touchDirs[dir] = pressed;
    },
    onTouchJump: (pressed) => {
      if (pressed) {
        audio.unlock();
      }
      if (pressed && !touchJumpHeld) {
        jumpQueued = true;
      }
      touchJumpHeld = pressed;
    }
  });

  const clearInputs = () => {
    heldCodes.clear();
    touchDirs.up = false;
    touchDirs.down = false;
    touchDirs.left = false;
    touchDirs.right = false;
    touchJumpHeld = false;
    jumpQueued = false;
    hud.clearTouchActive();
  };

  // Clicking the canvas center directly starts gameplay from title screen
  const onCanvasPointerDown = () => {
    audio.unlock();
    if (state.mode === "title") {
      startGame(state);
      hud.sync(state, audio.isMuted());
    }
  };
  canvas.addEventListener("pointerdown", onCanvasPointerDown);

  const onKeyDown = (e: KeyboardEvent) => {
    if (PREVENT_DEFAULT_CODES.has(e.code)) {
      e.preventDefault();
    }

    if (e.code === "KeyM" && !e.repeat) {
      const muted = audio.toggleMute();
      hud.showToast(muted ? "Audio Muted" : "Audio Enabled");
      hud.sync(state, muted);
      return;
    }

    if (!e.repeat) {
      audio.unlock();
    }

    if ((e.code === "KeyP" || e.code === "Escape") && !e.repeat) {
      togglePause(state);
      hud.sync(state, audio.isMuted());
      return;
    }

    if (e.code === "KeyR" && !e.repeat) {
      handleRestartStage(true);
      return;
    }

    if ((e.code === "Enter" || e.code === "Space") && !e.repeat) {
      if (state.mode === "title" || state.mode === "stage_clear" || state.mode === "victory") {
        handlePrimaryAction();
        return;
      }
    }

    if (e.code === "Space" && !e.repeat) {
      jumpQueued = true;
    }

    heldCodes.add(e.code);
  };
  window.addEventListener("keydown", onKeyDown);

  const onKeyUp = (e: KeyboardEvent) => {
    heldCodes.delete(e.code);
  };
  window.addEventListener("keyup", onKeyUp);

  const onBlur = () => {
    clearInputs();
  };
  window.addEventListener("blur", onBlur);

  const onResize = () => {
    scene.resize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener("resize", onResize);

  let cachedRendererName: string | null = null;

  // Read-only debug snapshot for automated browser playability verification
  Object.defineProperty(window, "__GAME_DEBUG__", {
    configurable: true,
    enumerable: true,
    get: () => {
      if (cachedRendererName === null) {
        cachedRendererName = scene.getRendererInfo();
      }
      const stage = getCurrentStage(state);
      return Object.freeze({
        mode: state.mode,
        stageIndex: state.stageIndex,
        stageCount: state.stages.length,
        stageName: stage.name,
        score: state.score,
        shardsCollected: state.collectedShardIds.length,
        shardsTotal: stage.shards.length,
        totalShardsCollected: state.totalShardsCollected,
        timer: Number(state.stageTime.toFixed(2)),
        totalTime: Number(state.totalTime.toFixed(2)),
        falls: state.falls,
        muted: audio.isMuted(),
        fps: Math.round(smoothedFps),
        renderer: cachedRendererName,
        player: Object.freeze({
          x: Number(state.player.x.toFixed(3)),
          y: Number(state.player.y.toFixed(3)),
          z: Number(state.player.z.toFixed(3)),
          vx: Number(state.player.vx.toFixed(3)),
          vy: Number(state.player.vy.toFixed(3)),
          vz: Number(state.player.vz.toFixed(3)),
          grounded: state.player.grounded
        })
      });
    }
  });

  hud.sync(state, audio.isMuted());

  let appDisposed = false;
  const disposeApp = () => {
    if (appDisposed) return;
    appDisposed = true;
    clearInputs();
    canvas.removeEventListener("pointerdown", onCanvasPointerDown);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("resize", onResize);
    hud.dispose();
    audio.dispose();
    scene.dispose();
  };

  const frameInput: InputState = {
    moveX: 0,
    moveZ: 0,
    jumpHeld: false,
    jumpPressed: false
  };

  const lifecycle = new FrameLifecycleController({
    window,
    document,
    canvas,
    onPause: () => {
      clearInputs();
      audio.suspend();
    },
    onResume: () => {
      audio.resume();
    },
    onContextRestored: () => {
      scene.resize(window.innerWidth, window.innerHeight, true);
    },
    onFrame: (rawDt) => {
      smoothedFps = smoothedFps * 0.9 + (1 / rawDt) * 0.1;

      frameInput.moveX =
        (heldCodes.has("KeyD") || heldCodes.has("ArrowRight") || touchDirs.right ? 1 : 0) -
        (heldCodes.has("KeyA") || heldCodes.has("ArrowLeft") || touchDirs.left ? 1 : 0);
      frameInput.moveZ =
        (heldCodes.has("KeyS") || heldCodes.has("ArrowDown") || touchDirs.down ? 1 : 0) -
        (heldCodes.has("KeyW") || heldCodes.has("ArrowUp") || touchDirs.up ? 1 : 0);
      frameInput.jumpHeld = heldCodes.has("Space") || touchJumpHeld;
      frameInput.jumpPressed = jumpQueued;
      jumpQueued = false;

      const events = stepSim(state, frameInput, rawDt);
      if (events.length > 0) {
        scene.triggerEvents(events);
        let runCompleted = false;
        for (const ev of events) {
          audio.play(ev.type);
          if (ev.type === "shard") {
            hud.showToast(`+${ev.points ?? 100} Amber Shard!`);
          } else if (ev.type === "checkpoint") {
            hud.showToast("Checkpoint Activated (+50)");
          } else if (ev.type === "jump_pad") {
            hud.showToast("Sky Boost!");
          } else if (ev.type === "victory") {
            runCompleted = true;
          }
        }
        reportScore(runCompleted);
      }

      scene.render(state, rawDt);
      hud.sync(state, audio.isMuted());
    },
    onDispose: disposeApp
  });

  lifecycle.start();
}

main();
