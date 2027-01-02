import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_CONFIG } from "../src/config.js";
import { HudController } from "../src/hud.js";
import { STAGES } from "../src/levels.js";
import { createInitialState, startGame, togglePause } from "../src/sim.js";

class MockClassList {
  public readonly classes = new Set<string>();
  public addCalls = 0;
  public removeCalls = 0;
  public toggleCalls = 0;

  add(name: string): void {
    this.addCalls += 1;
    this.classes.add(name);
  }

  remove(name: string): void {
    this.removeCalls += 1;
    this.classes.delete(name);
  }

  toggle(name: string, force?: boolean): boolean {
    this.toggleCalls += 1;
    const shouldHave = force ?? !this.classes.has(name);
    if (shouldHave) {
      this.classes.add(name);
    } else {
      this.classes.delete(name);
    }
    return shouldHave;
  }

  contains(name: string): boolean {
    return this.classes.has(name);
  }
}

class MockElement {
  private _textContent = "";
  public textWrites = 0;
  public readonly classList = new MockClassList();
  public readonly style: Record<string, string> = {};
  public readonly dataset: Record<string, string> = {};
  public readonly listeners = new Map<string, Set<EventListener>>();
  public queryChildren: MockElement[] = [];

  constructor(public readonly id: string) {}

  get textContent(): string {
    return this._textContent;
  }

  set textContent(value: string) {
    this.textWrites += 1;
    this._textContent = value;
  }

  addEventListener(type: string, listener: EventListener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  querySelectorAll(): MockElement[] {
    return this.queryChildren;
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }
}

const HUD_ELEMENT_IDS = [
  "hud-stage",
  "hud-shards",
  "hud-score",
  "hud-timer",
  "btn-mute",
  "btn-pause",
  "btn-restart",
  "hud-toast",
  "overlay",
  "overlay-badge",
  "overlay-title",
  "overlay-subtitle",
  "overlay-stats",
  "stat-score",
  "stat-shards",
  "stat-time",
  "btn-primary",
  "btn-secondary",
  "overlay-keys",
  "touch-controls",
  "touch-jump"
] as const;

type HudElementId = (typeof HUD_ELEMENT_IDS)[number];

function createHudHarness(t: test.TestContext) {
  const elements = new Map<HudElementId, MockElement>();
  for (const id of HUD_ELEMENT_IDS) {
    elements.set(id, new MockElement(id));
  }

  const touchDirs = (["up", "down", "left", "right"] as const).map((dir) => {
    const btn = new MockElement(`dir-${dir}`);
    btn.dataset.dir = dir;
    return btn;
  });
  elements.get("touch-controls")!.queryChildren = touchDirs;

  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevWindow = (globalThis as Record<string, unknown>).window;

  (globalThis as Record<string, unknown>).document = {
    getElementById: (id: string) => elements.get(id as HudElementId) ?? null
  };
  (globalThis as Record<string, unknown>).window = {
    setTimeout,
    clearTimeout
  };

  t.after(() => {
    if (prevDocument === undefined) {
      delete (globalThis as Record<string, unknown>).document;
    } else {
      (globalThis as Record<string, unknown>).document = prevDocument;
    }
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  const hud = new HudController({
    onPrimaryAction: () => {},
    onSecondaryAction: () => {},
    onToggleMute: () => {},
    onTogglePause: () => {},
    onRestart: () => {},
    onTouchDir: () => {},
    onTouchJump: () => {}
  });

  const get = (id: HudElementId): MockElement => elements.get(id)!;

  const resetCounters = () => {
    for (const el of elements.values()) {
      el.textWrites = 0;
      el.classList.addCalls = 0;
      el.classList.removeCalls = 0;
      el.classList.toggleCalls = 0;
    }
  };

  const totalTextWrites = () => {
    let sum = 0;
    for (const el of elements.values()) {
      sum += el.textWrites;
    }
    return sum;
  };

  const totalClassOps = () => {
    let sum = 0;
    for (const el of elements.values()) {
      sum += el.classList.addCalls + el.classList.removeCalls + el.classList.toggleCalls;
    }
    return sum;
  };

  return { hud, elements, touchDirs, get, resetCounters, totalTextWrites, totalClassOps };
}

test("HudController dirty-checks HUD pills, buttons, and touch-controls so unchanged frames do zero DOM writes", (t) => {
  const h = createHudHarness(t);
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "title");

  // First sync populates every HUD field once
  h.hud.sync(state, false);
  assert.equal(h.get("hud-stage").textContent, "1/3 · Sunlit Stepping Stones");
  assert.equal(h.get("hud-shards").textContent, "0/8");
  assert.equal(h.get("hud-score").textContent, "0");
  assert.equal(h.get("hud-timer").textContent, "0.0s");
  assert.equal(h.get("btn-mute").textContent, "Sound: On");
  assert.equal(h.get("btn-pause").textContent, "Pause");
  assert.equal(h.get("hud-stage").textWrites, 1);
  assert.equal(h.get("hud-shards").textWrites, 1);
  assert.equal(h.get("hud-score").textWrites, 1);
  assert.equal(h.get("hud-timer").textWrites, 1);
  assert.equal(h.get("btn-mute").textWrites, 1);
  assert.equal(h.get("btn-pause").textWrites, 1);
  assert.equal(h.get("touch-controls").classList.toggleCalls, 1);

  // Repeated unchanged syncs perform ZERO DOM writes
  h.resetCounters();
  for (let i = 0; i < 60; i++) {
    h.hud.sync(state, false);
  }
  assert.equal(h.totalTextWrites(), 0, "zero textContent writes on unchanged frames");
  assert.equal(h.totalClassOps(), 0, "zero classList mutations on unchanged frames");

  // Transition to playing mode writes only overlay hidden + touch-controls toggle
  startGame(state);
  h.hud.sync(state, false);
  assert.equal(h.totalTextWrites(), 0, "no text pills changed on title -> playing");
  assert.equal(h.get("touch-controls").classList.toggleCalls, 1);
  assert.equal(h.get("touch-controls").classList.contains("active-mode"), true);
  assert.equal(h.get("overlay").classList.addCalls, 1);

  // Sub-tenth timer ticks (still format to "0.0s") perform zero writes
  h.resetCounters();
  state.stageTime = 0.016;
  h.hud.sync(state, false);
  state.stageTime = 0.032;
  h.hud.sync(state, false);
  state.stageTime = 0.049;
  h.hud.sync(state, false);
  assert.equal(h.totalTextWrites(), 0, "unchanged formatted timer writes nothing");
  assert.equal(h.totalClassOps(), 0);

  // Crossing 0.1s writes ONLY timerEl
  state.stageTime = 0.1;
  h.hud.sync(state, false);
  assert.equal(h.get("hud-timer").textContent, "0.1s");
  assert.equal(h.get("hud-timer").textWrites, 1);
  assert.equal(h.totalTextWrites(), 1);

  // Collecting a shard updates ONLY shardsEl and scoreEl
  h.resetCounters();
  state.collectedShardIds.push("s1-c1");
  state.score = 100;
  h.hud.sync(state, false);
  assert.equal(h.get("hud-shards").textContent, "1/8");
  assert.equal(h.get("hud-score").textContent, "100");
  assert.equal(h.get("hud-shards").textWrites, 1);
  assert.equal(h.get("hud-score").textWrites, 1);
  assert.equal(h.totalTextWrites(), 2);

  // Toggling mute updates ONLY muteBtn
  h.resetCounters();
  h.hud.sync(state, true);
  assert.equal(h.get("btn-mute").textContent, "Sound: Off");
  assert.equal(h.get("btn-mute").textWrites, 1);
  assert.equal(h.totalTextWrites(), 1);
  h.hud.sync(state, true);
  assert.equal(h.totalTextWrites(), 1, "subsequent muted frame writes nothing");

  // Pausing updates pauseBtn, touch-controls, and overlay stats once; unchanged paused frames write zero
  h.resetCounters();
  togglePause(state);
  h.hud.sync(state, true);
  assert.equal(h.get("btn-pause").textContent, "Resume");
  assert.equal(h.get("btn-pause").textWrites, 1);
  assert.equal(h.get("stat-score").textContent, "100");
  assert.equal(h.get("stat-shards").textContent, "1/8");
  assert.equal(h.get("stat-time").textContent, "0.1s");

  h.resetCounters();
  for (let i = 0; i < 30; i++) {
    h.hud.sync(state, true);
  }
  assert.equal(h.totalTextWrites(), 0, "zero DOM writes while paused");
  assert.equal(h.totalClassOps(), 0);

  h.hud.dispose();
});

test("HudController dirty-checks stage_clear and victory overlay stats across unchanged frames", (t) => {
  const h = createHudHarness(t);
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  state.score = 750;
  state.stageTime = 12.3;
  state.totalTime = 45.6;
  state.collectedShardIds.push("s1-c1", "s1-c2");
  state.totalShardsCollected = 18;
  h.hud.sync(state, false);

  // Enter stage_clear
  h.resetCounters();
  state.mode = "stage_clear";
  state.lastStageBonus = 500;
  state.lastTimeBonus = 150;
  h.hud.sync(state, false);
  assert.equal(h.get("stat-score").textContent, "750");
  assert.equal(h.get("stat-shards").textContent, "2/8");
  assert.equal(h.get("stat-time").textContent, "12.3s");
  assert.equal(h.get("stat-score").textWrites, 1);
  assert.equal(h.get("stat-shards").textWrites, 1);
  assert.equal(h.get("stat-time").textWrites, 1);

  // Subsequent stage_clear frames perform ZERO DOM writes when stats do not change
  h.resetCounters();
  for (let i = 0; i < 60; i++) {
    h.hud.sync(state, false);
  }
  assert.equal(h.totalTextWrites(), 0, "zero DOM writes on unchanged stage_clear frames");
  assert.equal(h.totalClassOps(), 0);

  // Changing score while in stage_clear writes ONLY scoreEl and statScoreEl
  state.score = 800;
  h.hud.sync(state, false);
  assert.equal(h.get("hud-score").textWrites, 1);
  assert.equal(h.get("stat-score").textWrites, 1);
  assert.equal(h.get("stat-shards").textWrites, 0);
  assert.equal(h.get("stat-time").textWrites, 0);
  assert.equal(h.totalTextWrites(), 2);

  // Transition to victory
  h.resetCounters();
  state.mode = "victory";
  h.hud.sync(state, false);
  assert.equal(h.get("stat-score").textContent, "800");
  assert.equal(h.get("stat-score").textWrites, 0, "statScoreEl already holds 800");
  assert.equal(h.get("stat-shards").textContent, "18/25");
  assert.equal(h.get("stat-shards").textWrites, 1);
  assert.equal(h.get("stat-time").textContent, "45.6s");
  assert.equal(h.get("stat-time").textWrites, 1);

  // Subsequent victory frames perform ZERO DOM writes
  h.resetCounters();
  for (let i = 0; i < 60; i++) {
    h.hud.sync(state, false);
  }
  assert.equal(h.totalTextWrites(), 0, "zero DOM writes on unchanged victory frames");
  assert.equal(h.totalClassOps(), 0);

  // Dispose removes listeners and blocks further sync writes
  h.hud.dispose();
  for (const el of h.elements.values()) {
    assert.equal(el.listenerCount(), 0);
  }
  for (const btn of h.touchDirs) {
    assert.equal(btn.listenerCount(), 0);
  }

  state.score = 9999;
  h.hud.sync(state, true);
  assert.equal(h.totalTextWrites(), 0, "sync after dispose writes nothing");
});

test("HudController clearTouchActive clears pressed states and timer short-circuit matches exact toFixed(1) near .x5 boundaries", (t) => {
  const h = createHudHarness(t);
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");

  // clearTouchActive removes active class only from active touch buttons
  h.touchDirs[0].classList.add("active");
  h.get("touch-jump").classList.add("active");
  h.resetCounters();
  for (const btn of h.touchDirs) {
    btn.classList.addCalls = 0;
    btn.classList.removeCalls = 0;
  }

  h.hud.clearTouchActive();
  assert.equal(h.touchDirs[0].classList.contains("active"), false);
  assert.equal(h.touchDirs[0].classList.removeCalls, 1);
  assert.equal(h.touchDirs[1].classList.removeCalls, 0);
  assert.equal(h.get("touch-jump").classList.contains("active"), false);
  assert.equal(h.get("touch-jump").classList.removeCalls, 1);

  // Calling again performs zero DOM writes
  h.hud.clearTouchActive();
  assert.equal(h.touchDirs[0].classList.removeCalls, 1);
  assert.equal(h.get("touch-jump").classList.removeCalls, 1);

  // Verify exact toFixed(1) parity across tricky .x5 IEEE-754 boundaries (including 0.15)
  const samples = [0, 0.049, 0.05, 0.149, 0.15, 0.151, 0.21, 0.249, 0.25, 1.35, 35.85, 35.86];
  for (const sample of samples) {
    state.stageTime = sample;
    h.hud.sync(state, false);
    assert.equal(
      h.get("hud-timer").textContent,
      `${sample.toFixed(1)}s`,
      `timer formatted accurately at ${sample}`
    );
  }

  // Direct jump 0.0 -> 0.15 -> 0.21 must never drift tenths tracking
  state.stageTime = 0;
  h.hud.sync(state, false);
  assert.equal(h.get("hud-timer").textContent, "0.0s");
  state.stageTime = 0.15;
  h.hud.sync(state, false);
  assert.equal(h.get("hud-timer").textContent, `${(0.15).toFixed(1)}s`);
  state.stageTime = 0.21;
  h.hud.sync(state, false);
  assert.equal(h.get("hud-timer").textContent, "0.2s");

  h.hud.dispose();
});
