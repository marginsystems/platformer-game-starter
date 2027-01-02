import { DEFAULT_CONFIG, type GameConfig } from "./config.js";
import {
  STAGES,
  samplePlatformPose,
  type PlatformPose,
  type StageDef,
  type Vec3
} from "./levels.js";

export type GameMode = "title" | "playing" | "paused" | "stage_clear" | "victory";

export interface InputState {
  /** Camera-relative lateral input: -1 (left) to +1 (right) */
  moveX: number;
  /** Camera-relative depth input: -1 (forward / -Z) to +1 (backward / +Z) */
  moveZ: number;
  /** True while jump button is currently held down */
  jumpHeld: boolean;
  /** True on the frame/step jump was newly pressed */
  jumpPressed: boolean;
}

export interface PlayerState {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  facingYaw: number;
  grounded: boolean;
  groundPlatformIndex: number;
  coyoteTimer: number;
  jumpBufferTimer: number;
  airJumpsLeft: number;
  runCycle: number;
  squash: number;
  jumpPadCooldown: number;
  shadowY: number;
}

export type SimEventType =
  | "jump"
  | "double_jump"
  | "land"
  | "shard"
  | "jump_pad"
  | "checkpoint"
  | "respawn"
  | "stage_clear"
  | "victory";

export interface SimEvent {
  type: SimEventType;
  x: number;
  y: number;
  z: number;
  points?: number;
}

export interface SimState {
  config: GameConfig;
  stages: readonly StageDef[];
  mode: GameMode;
  stageIndex: number;
  elapsed: number;
  stageTime: number;
  totalTime: number;
  stageClearTimer: number;
  score: number;
  lastStageBonus: number;
  lastTimeBonus: number;
  falls: number;
  totalShardsCollected: number;
  collectedShardIds: string[];
  activatedCheckpointIds: string[];
  respawnPoint: [number, number, number];
  platformPoses: PlatformPose[];
  player: PlayerState;
}

export const PLAYER_RADIUS = 0.44;
export const PLAYER_HEIGHT = 1.55;
export const SHARD_POINTS = 100;
export const CHECKPOINT_POINTS = 50;
export const STAGE_CLEAR_POINTS = 500;
export const STAGE_CLEAR_AUTO_ADVANCE_S = 2.4;

const MAX_DT = 0.05;
const GROUND_ACCEL = 48;
const GROUND_FRICTION = 36;
const AIR_ACCEL = 26;
const AIR_DRAG = 6;
const SHARD_PICKUP_RADIUS = 1.15;
const CHECKPOINT_RADIUS = 1.8;

function sampleStagePoses(stage: StageDef, elapsed: number): PlatformPose[] {
  return stage.platforms.map((platform) => samplePlatformPose(platform, elapsed));
}

function updateStagePosesInPlace(
  stage: StageDef,
  elapsed: number,
  poses: PlatformPose[]
): void {
  const count = stage.platforms.length;
  if (poses.length !== count) {
    poses.length = 0;
    for (let i = 0; i < count; i++) {
      poses.push(samplePlatformPose(stage.platforms[i], elapsed));
    }
    return;
  }

  for (let i = 0; i < count; i++) {
    const def = stage.platforms[i];
    const motion = def.motion;
    if (!motion) continue;
    const pose = poses[i];
    const angle = elapsed * motion.speed + (motion.phase ?? 0);
    const offset = Math.sin(angle) * motion.amplitude;
    const velocity = Math.cos(angle) * motion.amplitude * motion.speed;

    if (motion.axis === "x") {
      pose.x = def.pos[0] + offset;
      pose.topY = def.pos[1];
      pose.z = def.pos[2];
      pose.vx = velocity;
      pose.vy = 0;
      pose.vz = 0;
    } else if (motion.axis === "y") {
      pose.x = def.pos[0];
      pose.topY = def.pos[1] + offset;
      pose.z = def.pos[2];
      pose.vx = 0;
      pose.vy = velocity;
      pose.vz = 0;
    } else {
      pose.x = def.pos[0];
      pose.topY = def.pos[1];
      pose.z = def.pos[2] + offset;
      pose.vx = 0;
      pose.vy = 0;
      pose.vz = velocity;
    }
  }
}

function makePlayerAt(spawn: Vec3): PlayerState {
  return {
    x: spawn[0],
    y: spawn[1],
    z: spawn[2],
    vx: 0,
    vy: 0,
    vz: 0,
    facingYaw: Math.PI,
    grounded: true,
    groundPlatformIndex: 0,
    coyoteTimer: 0,
    jumpBufferTimer: 0,
    airJumpsLeft: 1,
    runCycle: 0,
    squash: 0,
    jumpPadCooldown: 0,
    shadowY: spawn[1]
  };
}

export function getCurrentStage(state: SimState): StageDef {
  return state.stages[state.stageIndex] ?? state.stages[0];
}

export function createInitialState(
  config: GameConfig = DEFAULT_CONFIG,
  stages: readonly StageDef[] = STAGES,
  mode: GameMode = "title"
): SimState {
  const stage = stages[0];
  return {
    config,
    stages,
    mode,
    stageIndex: 0,
    elapsed: 0,
    stageTime: 0,
    totalTime: 0,
    stageClearTimer: 0,
    score: 0,
    lastStageBonus: 0,
    lastTimeBonus: 0,
    falls: 0,
    totalShardsCollected: 0,
    collectedShardIds: [],
    activatedCheckpointIds: [],
    respawnPoint: [stage.spawn[0], stage.spawn[1], stage.spawn[2]],
    platformPoses: sampleStagePoses(stage, 0),
    player: makePlayerAt(stage.spawn)
  };
}

export function startGame(state: SimState): void {
  if (state.mode === "title") {
    state.mode = "playing";
  } else if (state.mode === "paused") {
    state.mode = "playing";
  } else if (state.mode === "stage_clear") {
    advanceToNextStage(state);
  } else if (state.mode === "victory") {
    resetFullRun(state, "playing");
  }
}

export function togglePause(state: SimState): void {
  if (state.mode === "playing") {
    state.mode = "paused";
  } else if (state.mode === "paused") {
    state.mode = "playing";
  }
}

export function resetFullRun(state: SimState, mode: GameMode = "playing"): void {
  const fresh = createInitialState(state.config, state.stages, mode);
  Object.assign(state, fresh);
}

export function loadStage(state: SimState, stageIndex: number, keepScore = true): void {
  const clamped = Math.max(0, Math.min(state.stages.length - 1, stageIndex));
  const stage = state.stages[clamped];
  state.stageIndex = clamped;
  state.stageTime = 0;
  state.stageClearTimer = 0;
  state.collectedShardIds = [];
  state.activatedCheckpointIds = [];
  state.respawnPoint = [stage.spawn[0], stage.spawn[1], stage.spawn[2]];
  state.platformPoses = sampleStagePoses(stage, state.elapsed);
  state.player = makePlayerAt(stage.spawn);
  if (!keepScore) {
    state.score = 0;
    state.totalTime = 0;
    state.falls = 0;
    state.totalShardsCollected = 0;
  }
  state.mode = "playing";
}

export function restartStage(state: SimState): void {
  if (state.mode === "victory") {
    resetFullRun(state, "playing");
    return;
  }
  const stage = getCurrentStage(state);
  // Keep run score intact but reset current stage attempt cleanly (avoiding shard farming exploits)
  const stageShardPenalty = state.collectedShardIds.length * SHARD_POINTS;
  const stageCheckpointPenalty = state.activatedCheckpointIds.length * CHECKPOINT_POINTS;
  // Restarting from stage_clear must also reverse the clear bonus, or re-clearing stacks it again
  const clearBonus = state.mode === "stage_clear" ? state.lastStageBonus + state.lastTimeBonus : 0;
  state.score = Math.max(0, state.score - stageShardPenalty - stageCheckpointPenalty - clearBonus);
  state.totalShardsCollected = Math.max(0, state.totalShardsCollected - state.collectedShardIds.length);
  state.stageTime = 0;
  state.stageClearTimer = 0;
  state.collectedShardIds = [];
  state.activatedCheckpointIds = [];
  state.respawnPoint = [stage.spawn[0], stage.spawn[1], stage.spawn[2]];
  state.platformPoses = sampleStagePoses(stage, state.elapsed);
  state.player = makePlayerAt(stage.spawn);
  state.mode = "playing";
}

export function advanceToNextStage(state: SimState): void {
  if (state.stageIndex + 1 < state.stages.length) {
    loadStage(state, state.stageIndex + 1, true);
  } else {
    state.mode = "victory";
  }
}

function approach(current: number, target: number, maxDelta: number): number {
  if (current < target) return Math.min(target, current + maxDelta);
  if (current > target) return Math.max(target, current - maxDelta);
  return target;
}

function normalizeAngleDelta(delta: number): number {
  let d = delta;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function findShadowSurfaceY(
  x: number,
  y: number,
  z: number,
  stage: StageDef,
  poses: readonly PlatformPose[]
): number {
  let best = stage.fallY;
  for (let i = 0; i < stage.platforms.length; i++) {
    const plat = stage.platforms[i];
    const pose = poses[i];
    const halfW = plat.size[0] * 0.5 + PLAYER_RADIUS * 0.35;
    const halfD = plat.size[2] * 0.5 + PLAYER_RADIUS * 0.35;
    if (
      Math.abs(x - pose.x) <= halfW &&
      Math.abs(z - pose.z) <= halfD &&
      pose.topY <= y + 0.2 &&
      pose.topY > best
    ) {
      best = pose.topY;
    }
  }
  return best;
}

export function stepSim(state: SimState, input: InputState, rawDt: number): SimEvent[] {
  const dt = Math.max(0, Math.min(MAX_DT, Number.isFinite(rawDt) ? rawDt : 0));
  const events: SimEvent[] = [];
  if (dt === 0) return events;

  const stage = getCurrentStage(state);

  // Even on title or stage_clear screens, advance ambient platform animation cleanly
  if (state.mode === "title" || state.mode === "victory") {
    state.elapsed += dt;
    updateStagePosesInPlace(stage, state.elapsed, state.platformPoses);
    state.player.squash = approach(state.player.squash, 0, dt * 5);
    return events;
  }

  if (state.mode === "paused") {
    return events;
  }

  if (state.mode === "stage_clear") {
    state.elapsed += dt;
    state.stageClearTimer += dt;
    updateStagePosesInPlace(stage, state.elapsed, state.platformPoses);
    state.player.squash = approach(state.player.squash, 0, dt * 5);
    if (state.stageClearTimer >= STAGE_CLEAR_AUTO_ADVANCE_S) {
      advanceToNextStage(state);
    }
    return events;
  }

  // Active playing mode
  const p = state.player;
  const cfg = state.config;
  const wasGrounded = p.grounded;

  const supportIdx =
    p.grounded &&
    p.groundPlatformIndex >= 0 &&
    p.groundPlatformIndex < state.platformPoses.length
      ? p.groundPlatformIndex
      : -1;
  let prevSupportX = 0;
  let prevSupportTopY = 0;
  let prevSupportZ = 0;
  if (supportIdx >= 0) {
    const prevPose = state.platformPoses[supportIdx];
    prevSupportX = prevPose.x;
    prevSupportTopY = prevPose.topY;
    prevSupportZ = prevPose.z;
  }

  state.elapsed += dt;
  state.stageTime += dt;
  state.totalTime += dt;
  updateStagePosesInPlace(stage, state.elapsed, state.platformPoses);
  const nextPoses = state.platformPoses;

  p.squash = approach(p.squash, 0, dt * 6.5);
  p.jumpPadCooldown = Math.max(0, p.jumpPadCooldown - dt);

  // Carry player cleanly with their supporting platform before player motion
  if (supportIdx >= 0 && supportIdx < nextPoses.length) {
    const nextPose = nextPoses[supportIdx];
    p.x += nextPose.x - prevSupportX;
    p.y += nextPose.topY - prevSupportTopY;
    p.z += nextPose.z - prevSupportZ;
  }

  // Coyote and jump buffer timers
  if (p.grounded) {
    p.coyoteTimer = cfg.coyoteMs / 1000;
    p.airJumpsLeft = 1;
  } else {
    p.coyoteTimer = Math.max(0, p.coyoteTimer - dt);
  }

  if (input.jumpPressed) {
    p.jumpBufferTimer = cfg.jumpBufferMs / 1000;
  } else {
    p.jumpBufferTimer = Math.max(0, p.jumpBufferTimer - dt);
  }

  // Horizontal velocity from camera-relative movement vector
  let inX = Number.isFinite(input.moveX) ? input.moveX : 0;
  let inZ = Number.isFinite(input.moveZ) ? input.moveZ : 0;
  const mag = Math.hypot(inX, inZ);
  if (mag > 1) {
    inX /= mag;
    inZ /= mag;
  }

  const targetVx = inX * cfg.moveSpeed;
  const targetVz = inZ * cfg.moveSpeed;
  const hasMoveInput = mag > 0.05;

  if (p.grounded) {
    const rate = hasMoveInput ? GROUND_ACCEL : GROUND_FRICTION;
    p.vx = approach(p.vx, targetVx, rate * dt);
    p.vz = approach(p.vz, targetVz, rate * dt);
  } else {
    const rate = hasMoveInput ? AIR_ACCEL : AIR_DRAG;
    p.vx = approach(p.vx, targetVx, rate * dt);
    p.vz = approach(p.vz, targetVz, rate * dt);
  }

  // Smooth facing yaw toward movement direction
  const horizSpeed = Math.hypot(p.vx, p.vz);
  if (horizSpeed > 0.25) {
    const targetYaw = Math.atan2(p.vx, p.vz);
    const deltaYaw = normalizeAngleDelta(targetYaw - p.facingYaw);
    p.facingYaw += deltaYaw * Math.min(1, dt * 14);
  }

  // Execute buffered ground/coyote jump OR double jump
  if (input.jumpPressed || p.jumpBufferTimer > 0) {
    if (p.grounded || p.coyoteTimer > 0) {
      p.vy = cfg.jumpSpeed;
      p.grounded = false;
      p.groundPlatformIndex = -1;
      p.coyoteTimer = 0;
      p.jumpBufferTimer = 0;
      p.squash = 0.24;
      events.push({ type: "jump", x: p.x, y: p.y, z: p.z });
    } else if (p.airJumpsLeft > 0) {
      p.vy = cfg.doubleJumpSpeed;
      p.airJumpsLeft -= 1;
      p.jumpBufferTimer = 0;
      p.squash = 0.28;
      events.push({ type: "double_jump", x: p.x, y: p.y, z: p.z });
    }
  }

  // Variable jump height: extra gravity when jump is released early while ascending
  let gravity = cfg.gravity;
  if (p.vy > 0 && !input.jumpHeld) {
    gravity = cfg.gravity * 2.15;
  } else if (p.vy < 0) {
    gravity = cfg.gravity * 1.12;
  }

  const prevY = p.y;
  p.vy = Math.max(-36, p.vy - gravity * dt);

  p.x += p.vx * dt;
  p.z += p.vz * dt;
  p.y += p.vy * dt;

  // Resolve collisions against all stage platforms
  p.grounded = false;
  p.groundPlatformIndex = -1;

  for (let i = 0; i < stage.platforms.length; i++) {
    const plat = stage.platforms[i];
    const pose = nextPoses[i];
    const halfW = plat.size[0] * 0.5;
    const halfD = plat.size[2] * 0.5;
    const minX = pose.x - halfW - PLAYER_RADIUS;
    const maxX = pose.x + halfW + PLAYER_RADIUS;
    const minZ = pose.z - halfD - PLAYER_RADIUS;
    const maxZ = pose.z + halfD + PLAYER_RADIUS;
    const topY = pose.topY;
    const bottomY = topY - plat.size[1];

    if (p.x < minX || p.x > maxX || p.z < minZ || p.z > maxZ) {
      continue;
    }

    // Swept top-surface landing check (handles fast descent and upward moving lifts)
    const landingTolerance = 0.22;
    if (p.vy <= 0.15 && prevY >= topY - landingTolerance && p.y <= topY + 0.08) {
      const impactSpeed = Math.abs(p.vy);
      p.y = topY;
      p.vy = 0;
      p.grounded = true;
      p.groundPlatformIndex = i;
      p.airJumpsLeft = 1;
      if (!wasGrounded && impactSpeed > 3.0) {
        p.squash = -Math.min(0.28, impactSpeed * 0.02);
        events.push({ type: "land", x: p.x, y: p.y, z: p.z });
      }
      continue;
    }

    // Underside head bonk
    const prevHead = prevY + PLAYER_HEIGHT;
    const nextHead = p.y + PLAYER_HEIGHT;
    if (p.vy > 0 && prevHead <= bottomY + 0.18 && nextHead > bottomY) {
      p.y = bottomY - PLAYER_HEIGHT;
      p.vy = 0;
      continue;
    }

    // Side wall push-out when overlapping vertical body of platform
    if (p.y < topY - 0.12 && p.y + PLAYER_HEIGHT > bottomY + 0.08) {
      const penLeft = p.x - minX;
      const penRight = maxX - p.x;
      const penBack = p.z - minZ;
      const penFront = maxZ - p.z;
      const minPen = Math.min(penLeft, penRight, penBack, penFront);

      if (minPen === penLeft) {
        p.x = minX;
        if (p.vx > 0) p.vx = 0;
      } else if (minPen === penRight) {
        p.x = maxX;
        if (p.vx < 0) p.vx = 0;
      } else if (minPen === penBack) {
        p.z = minZ;
        if (p.vz > 0) p.vz = 0;
      } else {
        p.z = maxZ;
        if (p.vz < 0) p.vz = 0;
      }
    }
  }

  // Update run animation cycle
  if (p.grounded && horizSpeed > 0.35) {
    p.runCycle += dt * (4.5 + horizSpeed * 1.1);
  } else if (p.grounded) {
    p.runCycle = approach(p.runCycle % (Math.PI * 2), 0, dt * 8);
  }

  // Jump pads
  if (p.jumpPadCooldown <= 0) {
    for (const pad of stage.jumpPads) {
      const dx = p.x - pad.pos[0];
      const dz = p.z - pad.pos[2];
      const dy = p.y - pad.pos[1];
      if (dx * dx + dz * dz <= pad.radius * pad.radius && dy >= -0.45 && dy <= 0.95) {
        p.vy = pad.boostY;
        p.grounded = false;
        p.groundPlatformIndex = -1;
        p.airJumpsLeft = 1;
        p.coyoteTimer = 0;
        p.jumpPadCooldown = 0.25;
        p.squash = 0.32;
        events.push({ type: "jump_pad", x: pad.pos[0], y: pad.pos[1], z: pad.pos[2] });
        break;
      }
    }
  }

  // Collectible amber shards
  const centerY = p.y + PLAYER_HEIGHT * 0.52;
  for (const shard of stage.shards) {
    if (state.collectedShardIds.includes(shard.id)) continue;
    const dx = p.x - shard.pos[0];
    const dy = centerY - shard.pos[1];
    const dz = p.z - shard.pos[2];
    if (dx * dx + dy * dy + dz * dz <= SHARD_PICKUP_RADIUS * SHARD_PICKUP_RADIUS) {
      state.collectedShardIds.push(shard.id);
      state.totalShardsCollected += 1;
      state.score += SHARD_POINTS;
      events.push({
        type: "shard",
        x: shard.pos[0],
        y: shard.pos[1],
        z: shard.pos[2],
        points: SHARD_POINTS
      });
    }
  }

  // Checkpoints
  for (const cp of stage.checkpoints) {
    if (state.activatedCheckpointIds.includes(cp.id)) continue;
    const dx = p.x - cp.pos[0];
    const dz = p.z - cp.pos[2];
    const dy = Math.abs(p.y - cp.pos[1]);
    if (dx * dx + dz * dz <= CHECKPOINT_RADIUS * CHECKPOINT_RADIUS && dy <= 2.2) {
      state.activatedCheckpointIds.push(cp.id);
      state.respawnPoint = [cp.respawn[0], cp.respawn[1], cp.respawn[2]];
      state.score += CHECKPOINT_POINTS;
      events.push({
        type: "checkpoint",
        x: cp.pos[0],
        y: cp.pos[1],
        z: cp.pos[2],
        points: CHECKPOINT_POINTS
      });
    }
  }

  // Goal portal check
  {
    const g = stage.goal;
    const dx = p.x - g.pos[0];
    const dz = p.z - g.pos[2];
    const dy = p.y - g.pos[1];
    if (dx * dx + dz * dz <= g.radius * g.radius && dy >= -0.8 && dy <= 2.8) {
      const timeBonus = Math.max(0, Math.round((stage.parSeconds - state.stageTime) * 10));
      state.lastStageBonus = STAGE_CLEAR_POINTS;
      state.lastTimeBonus = timeBonus;
      state.score += STAGE_CLEAR_POINTS + timeBonus;
      state.stageClearTimer = 0;

      if (state.stageIndex + 1 < state.stages.length) {
        state.mode = "stage_clear";
        events.push({
          type: "stage_clear",
          x: g.pos[0],
          y: g.pos[1] + 1.2,
          z: g.pos[2],
          points: STAGE_CLEAR_POINTS + timeBonus
        });
      } else {
        state.mode = "victory";
        events.push({
          type: "victory",
          x: g.pos[0],
          y: g.pos[1] + 1.2,
          z: g.pos[2],
          points: STAGE_CLEAR_POINTS + timeBonus
        });
      }
      return events;
    }
  }

  // Fall out-of-bounds respawn
  if (p.y < stage.fallY) {
    state.falls += 1;
    p.x = state.respawnPoint[0];
    p.y = state.respawnPoint[1] + 0.15;
    p.z = state.respawnPoint[2];
    p.vx = 0;
    p.vy = 0;
    p.vz = 0;
    p.grounded = false;
    p.groundPlatformIndex = -1;
    p.coyoteTimer = 0;
    p.jumpBufferTimer = 0;
    p.airJumpsLeft = 1;
    p.squash = -0.2;
    events.push({ type: "respawn", x: p.x, y: p.y, z: p.z });
  }

  // Compute contact shadow height directly below player
  p.shadowY = p.grounded ? p.y : findShadowSurfaceY(p.x, p.y, p.z, stage, nextPoses);

  return events;
}
