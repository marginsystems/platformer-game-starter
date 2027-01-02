import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { DEFAULT_CONFIG, parseConfig } from "../src/config.js";
import { STAGES, samplePlatformPose } from "../src/levels.js";
import {
  CHECKPOINT_POINTS,
  SHARD_POINTS,
  STAGE_CLEAR_AUTO_ADVANCE_S,
  STAGE_CLEAR_POINTS,
  createInitialState,
  getCurrentStage,
  restartStage,
  startGame,
  stepSim,
  togglePause,
  type InputState,
  type SimEvent
} from "../src/sim.js";

const IDLE_INPUT: InputState = {
  moveX: 0,
  moveZ: 0,
  jumpHeld: false,
  jumpPressed: false
};

function stepFrames(
  state: ReturnType<typeof createInitialState>,
  frames: number,
  inputFn: (frameIndex: number) => InputState,
  dt = 1 / 60
): SimEvent[] {
  const all: SimEvent[] = [];
  for (let i = 0; i < frames; i++) {
    all.push(...stepSim(state, inputFn(i), dt));
  }
  return all;
}

test("game.json parses cleanly through parseConfig", () => {
  const raw = JSON.parse(
    fs.readFileSync(new URL("../../game.json", import.meta.url), "utf8")
  );
  const cfg = parseConfig(raw);
  assert.equal(cfg.name, "Skyhop Starter");
  assert.ok(cfg.gravity > 10);
  assert.ok(cfg.moveSpeed > 4);
  assert.ok(cfg.sky.top.startsWith("#"));
  assert.ok(cfg.sky.horizon.startsWith("#"));
  assert.ok(cfg.sky.glow.startsWith("#"));
});

test("all 3 handcrafted stages have valid spawn over platform, shards, jump pads, checkpoints, and goal", () => {
  assert.equal(STAGES.length, 3);
  for (const stage of STAGES) {
    assert.ok(stage.platforms.length >= 5, `${stage.id} has platforms`);
    assert.ok(stage.shards.length >= 6, `${stage.id} has shards`);
    assert.ok(stage.jumpPads.length >= 1, `${stage.id} has jump pads`);
    assert.ok(stage.checkpoints.length >= 1, `${stage.id} has checkpoints`);

    const startPlat = stage.platforms[0];
    const [sx, sy, sz] = stage.spawn;
    const halfW = startPlat.size[0] * 0.5;
    const halfD = startPlat.size[2] * 0.5;
    assert.ok(
      Math.abs(sx - startPlat.pos[0]) <= halfW &&
        Math.abs(sz - startPlat.pos[2]) <= halfD &&
        Math.abs(sy - startPlat.pos[1]) < 0.01,
      `${stage.id} spawn sits cleanly on first platform`
    );
  }
});

test("camera-relative horizontal movement accelerates and stops cleanly", () => {
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  const startX = state.player.x;
  const startZ = state.player.z;

  stepFrames(state, 20, () => ({ ...IDLE_INPUT, moveX: 1, moveZ: -1 }));
  assert.ok(state.player.x > startX + 1.0, "moved right");
  assert.ok(state.player.z < startZ - 1.0, "moved forward (-Z)");
  assert.equal(state.player.grounded, true);

  stepFrames(state, 45, () => IDLE_INPUT);
  assert.ok(Math.abs(state.player.vx) < 0.05, "horizontal velocity settled to zero");
  assert.ok(Math.abs(state.player.vz) < 0.05, "depth velocity settled to zero");
});

test("coyote time allows jumping shortly after walking off a ledge", () => {
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  const plat = getCurrentStage(state).platforms[0];
  // Start running right at the +X cliff edge of the starting platform
  state.player.x = plat.pos[0] + plat.size[0] * 0.5 + 0.4;
  state.player.vx = 6;
  state.player.z = 0;

  // Run off the edge for 4 frames (~67ms < 120ms coyote window)
  stepFrames(state, 4, () => ({ ...IDLE_INPUT, moveX: 1 }));
  assert.equal(state.player.grounded, false, "player walked off ledge");
  assert.ok(state.player.coyoteTimer > 0, "coyote timer still active");

  // Pressing jump now triggers a ground/coyote jump (preserving double jump!)
  const events = stepSim(state, { ...IDLE_INPUT, jumpHeld: true, jumpPressed: true }, 1 / 60);
  assert.ok(events.some((e) => e.type === "jump"), "emitted coyote ground jump");
  assert.equal(state.player.airJumpsLeft, 1, "double jump preserved after coyote jump");

  // After coyote expires (>120ms off ledge), jumping consumes double jump instead
  const expired = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  expired.player.x = plat.pos[0] + plat.size[0] * 0.5 + 0.4;
  expired.player.vx = 6;
  stepFrames(expired, 12, () => ({ ...IDLE_INPUT, moveX: 1 }));
  assert.equal(expired.player.coyoteTimer, 0, "coyote timer expired after 200ms");
  const lateJump = stepSim(expired, { ...IDLE_INPUT, jumpHeld: true, jumpPressed: true }, 1 / 60);
  assert.ok(lateJump.some((e) => e.type === "double_jump"), "late jump used air jump");
  assert.equal(expired.player.airJumpsLeft, 0);
});

test("jump buffering triggers jump immediately upon touchdown", () => {
  const state2 = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  state2.player.y = 0.4;
  state2.player.vy = -9;
  state2.player.grounded = false;
  state2.player.groundPlatformIndex = -1;
  state2.player.coyoteTimer = 0;
  state2.player.airJumpsLeft = 0;

  // Press jump in mid-air 3 frames before touchdown
  const ev = stepFrames(state2, 10, (i) => ({
    ...IDLE_INPUT,
    jumpHeld: true,
    jumpPressed: i === 0
  }));
  assert.ok(ev.some((e) => e.type === "land"), "landed on platform");
  assert.ok(ev.some((e) => e.type === "jump"), "buffered jump fired on landing");
  assert.ok(state2.player.vy > 4, "player ascended from buffered jump");
});

test("variable jump height and double jump behave accurately", () => {
  const shortHop = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  const fullJump = createInitialState(DEFAULT_CONFIG, STAGES, "playing");

  let shortApex = 0;
  let fullApex = 0;

  for (let i = 0; i < 45; i++) {
    stepSim(
      shortHop,
      { ...IDLE_INPUT, jumpHeld: i < 4, jumpPressed: i === 0 },
      1 / 60
    );
    stepSim(
      fullJump,
      { ...IDLE_INPUT, jumpHeld: true, jumpPressed: i === 0 },
      1 / 60
    );
    shortApex = Math.max(shortApex, shortHop.player.y);
    fullApex = Math.max(fullApex, fullJump.player.y);
  }

  assert.ok(
    fullApex > shortApex + 0.6,
    `full jump (${fullApex.toFixed(2)}) higher than short hop (${shortApex.toFixed(2)})`
  );

  // Double jump works once in air and cannot trigger a third time before landing
  const dj = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  stepSim(dj, { ...IDLE_INPUT, jumpHeld: true, jumpPressed: true }, 1 / 60);
  stepFrames(dj, 12, () => ({ ...IDLE_INPUT, jumpHeld: true }));
  const second = stepSim(dj, { ...IDLE_INPUT, jumpHeld: true, jumpPressed: true }, 1 / 60);
  assert.ok(second.some((e) => e.type === "double_jump"), "second press triggered double jump");
  assert.equal(dj.player.airJumpsLeft, 0);

  const third = stepSim(dj, { ...IDLE_INPUT, jumpHeld: true, jumpPressed: true }, 1 / 60);
  assert.equal(
    third.some((e) => e.type === "double_jump" || e.type === "jump"),
    false,
    "no triple jump in mid-air"
  );
});

test("moving platform carries standing player cleanly without slipping", () => {
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  const stage = getCurrentStage(state);
  const ferryIdx = stage.platforms.findIndex((p) => p.motion !== undefined);
  assert.ok(ferryIdx >= 0, "stage 1 has a moving ferry platform");

  const startPose = samplePlatformPose(stage.platforms[ferryIdx], state.elapsed);
  state.player.x = startPose.x;
  state.player.y = startPose.topY;
  state.player.z = startPose.z;
  state.player.grounded = true;
  state.player.groundPlatformIndex = ferryIdx;

  // Stand still for 1.5 seconds while ferry oscillates
  stepFrames(state, 90, () => IDLE_INPUT);

  const endPose = state.platformPoses[ferryIdx];
  assert.equal(state.player.grounded, true, "remained grounded on moving platform");
  assert.equal(state.player.groundPlatformIndex, ferryIdx);
  assert.ok(
    Math.abs(state.player.x - endPose.x) < 0.05 && Math.abs(state.player.y - endPose.topY) < 0.05,
    "player stayed locked to moving platform center"
  );
  assert.ok(Math.abs(endPose.x - startPose.x) > 1.0, "platform actually translated");
});

test("jump pad launches player and refreshes double jump", () => {
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  const pad = getCurrentStage(state).jumpPads[0];
  state.player.x = pad.pos[0];
  state.player.y = pad.pos[1];
  state.player.z = pad.pos[2];
  state.player.airJumpsLeft = 0;

  const events = stepSim(state, IDLE_INPUT, 1 / 60);
  assert.ok(events.some((e) => e.type === "jump_pad"), "jump pad activated");
  assert.ok(state.player.vy >= pad.boostY - 1, "received upward boost");
  assert.equal(state.player.airJumpsLeft, 1, "double jump refreshed");
});

test("collectible shards award score once and checkpoints update respawn", () => {
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
  const stage = getCurrentStage(state);
  const shard = stage.shards[0];

  // Walk straight into the first shard
  state.player.x = shard.pos[0] - 0.1;
  state.player.y = 0;
  state.player.z = shard.pos[2];
  const ev1 = stepSim(state, IDLE_INPUT, 1 / 60);
  assert.ok(ev1.some((e) => e.type === "shard"));
  assert.equal(state.score, SHARD_POINTS);
  assert.equal(state.collectedShardIds.length, 1);

  // Standing on same spot does not double-collect
  const ev2 = stepSim(state, IDLE_INPUT, 1 / 60);
  assert.equal(ev2.some((e) => e.type === "shard"), false);
  assert.equal(state.score, SHARD_POINTS);

  // Activate checkpoint and verify fall respawns there
  const cp = stage.checkpoints[0];
  state.player.x = cp.pos[0];
  state.player.y = cp.pos[1];
  state.player.z = cp.pos[2];
  const cpEv = stepSim(state, IDLE_INPUT, 1 / 60);
  assert.ok(cpEv.some((e) => e.type === "checkpoint"));
  assert.equal(state.score, SHARD_POINTS + CHECKPOINT_POINTS);

  // Drop below fallY and confirm respawn at checkpoint
  state.player.y = stage.fallY - 1;
  const fallEv = stepSim(state, IDLE_INPUT, 1 / 60);
  assert.ok(fallEv.some((e) => e.type === "respawn"));
  assert.equal(state.falls, 1);
  assert.equal(state.player.x, cp.respawn[0]);
  assert.equal(state.player.z, cp.respawn[2]);
});

test("stage goal progression advances through all 3 stages to victory and pause/restart work", () => {
  const state = createInitialState(DEFAULT_CONFIG, STAGES, "title");
  assert.equal(state.mode, "title");
  startGame(state);
  assert.equal(state.mode, "playing");

  togglePause(state);
  assert.equal(state.mode, "paused");
  const frozenTime = state.stageTime;
  stepFrames(state, 10, () => ({ ...IDLE_INPUT, moveX: 1 }));
  assert.equal(state.stageTime, frozenTime, "paused state freezes simulation");
  togglePause(state);
  assert.equal(state.mode, "playing");

  // Clear Stage 1 -> Stage 2 -> Stage 3 -> Victory
  for (let s = 0; s < STAGES.length; s++) {
    const stage = getCurrentStage(state);
    state.player.x = stage.goal.pos[0];
    state.player.y = stage.goal.pos[1];
    state.player.z = stage.goal.pos[2];
    const events = stepSim(state, IDLE_INPUT, 1 / 60);

    if (s < STAGES.length - 1) {
      assert.equal(state.mode, "stage_clear");
      assert.ok(events.some((e) => e.type === "stage_clear"));
      assert.ok(state.score >= STAGE_CLEAR_POINTS * (s + 1));
      // Auto-advance timer transitions to next stage
      stepFrames(state, Math.ceil(STAGE_CLEAR_AUTO_ADVANCE_S * 60) + 2, () => IDLE_INPUT);
      assert.equal(state.mode, "playing");
      assert.equal(state.stageIndex, s + 1);
    } else {
      assert.equal(state.mode, "victory");
      assert.ok(events.some((e) => e.type === "victory"));
    }
  }

  // Restart from victory resets to fresh Stage 1 run
  restartStage(state);
  assert.equal(state.mode, "playing");
  assert.equal(state.stageIndex, 0);
  assert.equal(state.score, 0);
});

test("stepSim updates platformPoses in place matching pure samplePlatformPose across all moving axes", () => {
  for (let stageIdx = 0; stageIdx < STAGES.length; stageIdx++) {
    const state = createInitialState(DEFAULT_CONFIG, STAGES, "playing");
    if (stageIdx > 0) {
      // Advance directly via stepSim after reaching stage
      state.stageIndex = stageIdx;
      state.platformPoses = STAGES[stageIdx].platforms.map((plat) => samplePlatformPose(plat, 0));
    }
    const stage = getCurrentStage(state);
    const initialArrayRef = state.platformPoses;
    const initialItemRefs = state.platformPoses.slice();

    stepFrames(state, 45, () => IDLE_INPUT, 1 / 60);

    assert.equal(state.platformPoses, initialArrayRef, "platformPoses array is reused in place");
    for (let i = 0; i < stage.platforms.length; i++) {
      assert.equal(
        state.platformPoses[i],
        initialItemRefs[i],
        `stage ${stage.id} pose[${i}] object reused in place`
      );
      const expected = samplePlatformPose(stage.platforms[i], state.elapsed);
      assert.deepEqual(state.platformPoses[i], expected);
    }
  }
});
