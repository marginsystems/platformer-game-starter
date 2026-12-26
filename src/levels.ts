export type Vec3 = readonly [number, number, number];

export type PlatformStyle = "grass" | "stone" | "moving";

export interface PlatformMotion {
  axis: "x" | "y" | "z";
  amplitude: number;
  speed: number;
  phase?: number;
}

export interface PlatformDef {
  id: string;
  /** Center X, top walkable surface Y, center Z */
  pos: Vec3;
  /** Width (X), slab thickness (Y), depth (Z) */
  size: Vec3;
  style: PlatformStyle;
  motion?: PlatformMotion;
  decor?: "trees" | "pillars" | "arch" | "none";
}

export interface ShardDef {
  id: string;
  pos: Vec3;
}

export interface JumpPadDef {
  id: string;
  pos: Vec3;
  radius: number;
  boostY: number;
}

export interface CheckpointDef {
  id: string;
  pos: Vec3;
  respawn: Vec3;
}

export interface GoalDef {
  pos: Vec3;
  radius: number;
}

export interface StageDef {
  id: string;
  name: string;
  spawn: Vec3;
  fallY: number;
  parSeconds: number;
  platforms: readonly PlatformDef[];
  shards: readonly ShardDef[];
  jumpPads: readonly JumpPadDef[];
  checkpoints: readonly CheckpointDef[];
  goal: GoalDef;
}

export interface PlatformPose {
  x: number;
  topY: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
}

export function samplePlatformPose(def: PlatformDef, elapsed: number): PlatformPose {
  let x = def.pos[0];
  let topY = def.pos[1];
  let z = def.pos[2];
  let vx = 0;
  let vy = 0;
  let vz = 0;

  if (def.motion) {
    const { axis, amplitude, speed, phase = 0 } = def.motion;
    const angle = elapsed * speed + phase;
    const offset = Math.sin(angle) * amplitude;
    const velocity = Math.cos(angle) * amplitude * speed;

    if (axis === "x") {
      x += offset;
      vx = velocity;
    } else if (axis === "y") {
      topY += offset;
      vy = velocity;
    } else {
      z += offset;
      vz = velocity;
    }
  }

  return { x, topY, z, vx, vy, vz };
}

export const STAGES: readonly StageDef[] = [
  {
    id: "sunlit-steps",
    name: "Sunlit Stepping Stones",
    spawn: [-1.0, 0, 2.2],
    fallY: -12,
    parSeconds: 45,
    platforms: [
      { id: "s1-start", pos: [0, 0, 0], size: [9.6, 1.7, 9.6], style: "grass", decor: "trees" },
      { id: "s1-step1", pos: [2.4, 1.0, -8.2], size: [5.4, 1.4, 5.2], style: "grass", decor: "none" },
      { id: "s1-pad-isle", pos: [-2.2, 2.2, -14.8], size: [6.4, 1.5, 5.8], style: "stone", decor: "pillars" },
      { id: "s1-vista", pos: [-2.2, 6.0, -23.4], size: [7.4, 1.6, 6.6], style: "grass", decor: "trees" },
      {
        id: "s1-ferry",
        pos: [2.4, 6.4, -31.2],
        size: [4.8, 1.1, 4.6],
        style: "moving",
        motion: { axis: "x", amplitude: 3.1, speed: 1.2, phase: 0 }
      },
      { id: "s1-goal", pos: [2.0, 7.2, -40.4], size: [8.6, 1.8, 8.4], style: "stone", decor: "arch" }
    ],
    shards: [
      { id: "s1-c1", pos: [1.5, 0.95, 2.2] },
      { id: "s1-c2", pos: [-1.0, 0.95, -1.2] },
      { id: "s1-c3", pos: [1.8, 0.95, -2.2] },
      { id: "s1-c4", pos: [2.4, 1.95, -8.2] },
      { id: "s1-c5", pos: [-2.2, 6.0, -18.8] },
      { id: "s1-c6", pos: [-0.2, 6.95, -24.4] },
      { id: "s1-c7", pos: [2.4, 7.6, -31.2] },
      { id: "s1-c8", pos: [2.0, 8.15, -37.8] }
    ],
    jumpPads: [{ id: "s1-jp1", pos: [-2.2, 2.2, -15.8], radius: 1.45, boostY: 17.2 }],
    checkpoints: [{ id: "s1-cp1", pos: [-3.8, 6.0, -22.2], respawn: [-2.2, 6.0, -22.2] }],
    goal: { pos: [2.0, 7.2, -42.0], radius: 1.85 }
  },
  {
    id: "windmill-crossing",
    name: "Windmill Crossing",
    spawn: [0, 0, 1.8],
    fallY: -12,
    parSeconds: 55,
    platforms: [
      { id: "s2-start", pos: [0, 0, 0], size: [8.4, 1.6, 8.0], style: "grass", decor: "trees" },
      {
        id: "s2-lift",
        pos: [0, 1.8, -8.2],
        size: [4.8, 1.1, 4.8],
        style: "moving",
        motion: { axis: "y", amplitude: 1.8, speed: 1.35, phase: 0 }
      },
      { id: "s2-left", pos: [-4.6, 3.6, -15.2], size: [5.4, 1.5, 5.4], style: "stone", decor: "pillars" },
      { id: "s2-right", pos: [5.0, 4.1, -16.2], size: [4.8, 1.4, 4.8], style: "grass", decor: "none" },
      { id: "s2-mid", pos: [0, 4.8, -23.8], size: [7.8, 1.6, 6.6], style: "grass", decor: "trees" },
      {
        id: "s2-ferry1",
        pos: [-2.2, 8.2, -32.4],
        size: [4.6, 1.1, 4.4],
        style: "moving",
        motion: { axis: "x", amplitude: 2.8, speed: 1.4, phase: 0 }
      },
      {
        id: "s2-ferry2",
        pos: [2.2, 9.0, -39.6],
        size: [4.6, 1.1, 4.4],
        style: "moving",
        motion: { axis: "x", amplitude: 2.8, speed: 1.4, phase: Math.PI }
      },
      { id: "s2-goal", pos: [0, 9.8, -48.2], size: [8.6, 1.8, 8.4], style: "stone", decor: "arch" }
    ],
    shards: [
      { id: "s2-c1", pos: [0, 0.95, -1.6] },
      { id: "s2-c2", pos: [0, 4.4, -8.2] },
      { id: "s2-c3", pos: [-4.6, 4.55, -15.2] },
      { id: "s2-c4", pos: [5.0, 5.05, -16.2] },
      { id: "s2-c5", pos: [0, 8.7, -28.6] },
      { id: "s2-c6", pos: [-2.2, 9.3, -32.4] },
      { id: "s2-c7", pos: [2.2, 10.1, -39.6] },
      { id: "s2-c8", pos: [0, 10.75, -45.5] }
    ],
    jumpPads: [
      { id: "s2-jp1", pos: [5.0, 4.1, -17.0], radius: 1.4, boostY: 16.2 },
      { id: "s2-jp2", pos: [0, 4.8, -25.8], radius: 1.45, boostY: 17.6 }
    ],
    checkpoints: [{ id: "s2-cp1", pos: [-2.2, 4.8, -22.5], respawn: [0, 4.8, -22.5] }],
    goal: { pos: [0, 9.8, -49.8], radius: 1.85 }
  },
  {
    id: "cloudspire-citadel",
    name: "Cloudspire Citadel",
    spawn: [0, 0, 2.0],
    fallY: -12,
    parSeconds: 65,
    platforms: [
      { id: "s3-start", pos: [0, 0, 0], size: [8.6, 1.6, 8.2], style: "stone", decor: "pillars" },
      {
        id: "s3-bridge",
        pos: [0, 1.0, -10.0],
        size: [4.6, 1.1, 4.8],
        style: "moving",
        motion: { axis: "z", amplitude: 2.5, speed: 1.35, phase: 0 }
      },
      { id: "s3-spire", pos: [0, 1.8, -19.2], size: [6.2, 1.6, 6.0], style: "grass", decor: "trees" },
      { id: "s3-bastion", pos: [0, 6.0, -27.4], size: [7.4, 1.6, 6.6], style: "stone", decor: "pillars" },
      { id: "s3-step", pos: [-4.4, 7.6, -34.2], size: [4.8, 1.3, 4.8], style: "grass", decor: "none" },
      {
        id: "s3-elev",
        pos: [1.6, 9.8, -39.8],
        size: [4.6, 1.1, 4.6],
        style: "moving",
        motion: { axis: "y", amplitude: 2.0, speed: 1.45, phase: 0.7 }
      },
      { id: "s3-launch", pos: [-2.2, 12.0, -46.8], size: [5.4, 1.4, 5.4], style: "stone", decor: "none" },
      { id: "s3-goal", pos: [0, 16.2, -56.4], size: [9.2, 2.0, 9.0], style: "stone", decor: "arch" }
    ],
    shards: [
      { id: "s3-c1", pos: [-2.0, 0.95, -1.5] },
      { id: "s3-c2", pos: [2.0, 0.95, -1.5] },
      { id: "s3-c3", pos: [0, 2.2, -10.0] },
      { id: "s3-c4", pos: [0, 6.2, -23.2] },
      { id: "s3-c5", pos: [2.2, 6.95, -28.0] },
      { id: "s3-c6", pos: [-4.4, 8.55, -34.2] },
      { id: "s3-c7", pos: [1.6, 12.5, -39.8] },
      { id: "s3-c8", pos: [-1.0, 16.5, -51.4] },
      { id: "s3-c9", pos: [0, 17.15, -53.6] }
    ],
    jumpPads: [
      { id: "s3-jp1", pos: [0, 1.8, -20.2], radius: 1.45, boostY: 18.0 },
      { id: "s3-jp2", pos: [-2.2, 12.0, -47.8], radius: 1.45, boostY: 18.2 }
    ],
    checkpoints: [{ id: "s3-cp1", pos: [-2.4, 6.0, -26.2], respawn: [0, 6.0, -26.2] }],
    goal: { pos: [0, 16.2, -58.2], radius: 1.9 }
  }
];
