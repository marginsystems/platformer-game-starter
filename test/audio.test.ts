import assert from "node:assert/strict";
import test from "node:test";
import { AudioEngine } from "../src/audio.js";

class MockAudioParam {
  setValueAtTime(): void {}
  linearRampToValueAtTime(): void {}
  exponentialRampToValueAtTime(): void {}
}

class MockGainNode {
  public readonly gain = new MockAudioParam();
  public connectCalls = 0;
  public disconnectCalls = 0;
  public throwOnDisconnect = false;

  connect(): void {
    this.connectCalls += 1;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
    if (this.throwOnDisconnect) {
      throw new Error("already disconnected");
    }
  }
}

class MockOscillatorNode {
  public type: OscillatorType = "sine";
  public readonly frequency = new MockAudioParam();
  public onended: (() => void) | null = null;
  public connectCalls = 0;
  public disconnectCalls = 0;
  public started = false;
  public stopped = false;
  public throwOnDisconnect = false;

  connect(): void {
    this.connectCalls += 1;
  }

  disconnect(): void {
    this.disconnectCalls += 1;
    if (this.throwOnDisconnect) {
      throw new Error("already disconnected");
    }
  }

  start(): void {
    this.started = true;
  }

  stop(): void {
    this.stopped = true;
  }
}

class MockAudioContext {
  public state: string = "suspended";
  public currentTime = 1.0;
  public readonly destination = {};
  public resumeCalls = 0;
  public suspendCalls = 0;
  public closeCalls = 0;
  public readonly oscillators: MockOscillatorNode[] = [];
  public readonly gains: MockGainNode[] = [];

  createOscillator(): MockOscillatorNode {
    const osc = new MockOscillatorNode();
    this.oscillators.push(osc);
    return osc;
  }

  createGain(): MockGainNode {
    const gain = new MockGainNode();
    this.gains.push(gain);
    return gain;
  }

  resume(): Promise<void> {
    this.resumeCalls += 1;
    this.state = "running";
    return Promise.resolve();
  }

  suspend(): Promise<void> {
    this.suspendCalls += 1;
    this.state = "suspended";
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    this.state = "closed";
    return Promise.resolve();
  }
}

function setupAudioEnv(t: test.TestContext, initialState = "suspended") {
  const createdContexts: MockAudioContext[] = [];
  const storage = new Map<string, string>();

  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    location: { search: "" },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => {
        storage.set(key, val);
      }
    },
    AudioContext: class extends MockAudioContext {
      constructor() {
        super();
        this.state = initialState;
        createdContexts.push(this);
      }
    }
  };

  t.after(() => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  });

  return { createdContexts, storage };
}

test("AudioEngine recovers from iOS interrupted state in unlock() and resume()", (t) => {
  const env = setupAudioEnv(t, "interrupted");
  const audio = new AudioEngine();

  // resume() before unlock() must not spuriously create an AudioContext
  audio.resume();
  assert.equal(env.createdContexts.length, 0);

  // unlock() creates the context and resumes from iOS "interrupted" state
  audio.unlock();
  assert.equal(env.createdContexts.length, 1);
  const ctx = env.createdContexts[0];
  assert.equal(ctx.resumeCalls, 1);
  assert.equal(ctx.state, "running");

  // Simulate iOS Safari interruption (e.g. phone call / app switch)
  ctx.state = "interrupted";
  audio.resume();
  assert.equal(ctx.resumeCalls, 2);
  assert.equal(ctx.state, "running");

  // Another unlock() while interrupted also recovers cleanly
  ctx.state = "interrupted";
  audio.unlock();
  assert.equal(ctx.resumeCalls, 3);
  assert.equal(ctx.state, "running");

  audio.dispose();
  assert.equal(ctx.closeCalls, 1);
});

test("AudioEngine suspend(), setMuted(true), and resume() manage AudioContext lifecycle cleanly", (t) => {
  const env = setupAudioEnv(t, "suspended");
  const audio = new AudioEngine();

  // suspend() before context creation is a safe no-op
  audio.suspend();
  assert.equal(env.createdContexts.length, 0);

  audio.unlock();
  const ctx = env.createdContexts[0];
  assert.equal(ctx.state, "running");

  // Explicit suspend() transitions running -> suspended
  audio.suspend();
  assert.equal(ctx.suspendCalls, 1);
  assert.equal(ctx.state, "suspended");

  // Repeated suspend() while already suspended is a no-op
  audio.suspend();
  assert.equal(ctx.suspendCalls, 1);

  // resume() restarts suspended context when unmuted
  audio.resume();
  assert.equal(ctx.resumeCalls, 2);
  assert.equal(ctx.state, "running");

  // setMuted(true) suspends running context
  audio.setMuted(true);
  assert.equal(audio.isMuted(), true);
  assert.equal(ctx.suspendCalls, 2);
  assert.equal(ctx.state, "suspended");

  // resume() and unlock() do not resume while muted
  audio.resume();
  audio.unlock();
  assert.equal(ctx.resumeCalls, 2);
  assert.equal(ctx.state, "suspended");

  // toggleMute() unmutes and resumes context
  const mutedAfterToggle = audio.toggleMute();
  assert.equal(mutedAfterToggle, false);
  assert.equal(ctx.resumeCalls, 3);
  assert.equal(ctx.state, "running");

  // dispose() prevents further suspend/resume calls
  audio.dispose();
  ctx.state = "suspended";
  audio.resume();
  audio.suspend();
  assert.equal(ctx.resumeCalls, 3);
  assert.equal(ctx.suspendCalls, 2);
});

test("AudioEngine disconnects oscillator and gain nodes in osc.onended", (t) => {
  const env = setupAudioEnv(t, "running");
  const audio = new AudioEngine();

  audio.play("jump");
  assert.equal(env.createdContexts.length, 1);
  const ctx = env.createdContexts[0];
  assert.equal(ctx.oscillators.length, 1);
  assert.equal(ctx.gains.length, 1);

  const osc = ctx.oscillators[0];
  const gain = ctx.gains[0];
  assert.equal(osc.started, true);
  assert.equal(osc.stopped, true);
  assert.equal(typeof osc.onended, "function");

  osc.onended!();
  assert.equal(osc.disconnectCalls, 1);
  assert.equal(gain.disconnectCalls, 1);
  assert.equal(osc.onended, null, "clears onended closure after disconnect");

  // Throwing disconnect() inside onended is swallowed safely
  audio.play("double_jump");
  const osc2 = ctx.oscillators[1];
  const gain2 = ctx.gains[1];
  osc2.throwOnDisconnect = true;
  gain2.throwOnDisconnect = true;
  assert.doesNotThrow(() => {
    osc2.onended!();
  });
  assert.equal(osc2.disconnectCalls, 1);
  assert.equal(gain2.disconnectCalls, 1);

  audio.dispose();
});
