export interface SkyPalette {
  top: string;
  horizon: string;
  glow: string;
  fog: string;
}

export interface GameConfig {
  name: string;
  tagline: string;
  accentColor: string;
  sky: SkyPalette;
  gravity: number;
  moveSpeed: number;
  jumpSpeed: number;
  doubleJumpSpeed: number;
  coyoteMs: number;
  jumpBufferMs: number;
}

export const DEFAULT_CONFIG: GameConfig = {
  name: "Skyhop Starter",
  tagline: "Leap across sunlit floating islands, collect amber shards, and reach the sky portal.",
  accentColor: "#f59e0b",
  sky: {
    top: "#0284c7",
    horizon: "#bae6fd",
    glow: "#fde68a",
    fog: "#cceeff"
  },
  gravity: 28,
  moveSpeed: 8.6,
  jumpSpeed: 12.2,
  doubleJumpSpeed: 10.8,
  coyoteMs: 120,
  jumpBufferMs: 120
};

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

export function parseConfig(raw?: Partial<GameConfig> | null): GameConfig {
  const sky = raw?.sky;
  return {
    name: stringOr(raw?.name, DEFAULT_CONFIG.name),
    tagline: stringOr(raw?.tagline, DEFAULT_CONFIG.tagline),
    accentColor: stringOr(raw?.accentColor, DEFAULT_CONFIG.accentColor),
    sky: {
      top: stringOr(sky?.top, DEFAULT_CONFIG.sky.top),
      horizon: stringOr(sky?.horizon, DEFAULT_CONFIG.sky.horizon),
      glow: stringOr(sky?.glow, DEFAULT_CONFIG.sky.glow),
      fog: stringOr(sky?.fog, DEFAULT_CONFIG.sky.fog)
    },
    gravity: Math.max(8, finiteOr(raw?.gravity, DEFAULT_CONFIG.gravity)),
    moveSpeed: Math.max(2, finiteOr(raw?.moveSpeed, DEFAULT_CONFIG.moveSpeed)),
    jumpSpeed: Math.max(4, finiteOr(raw?.jumpSpeed, DEFAULT_CONFIG.jumpSpeed)),
    doubleJumpSpeed: Math.max(4, finiteOr(raw?.doubleJumpSpeed, DEFAULT_CONFIG.doubleJumpSpeed)),
    coyoteMs: Math.max(0, finiteOr(raw?.coyoteMs, DEFAULT_CONFIG.coyoteMs)),
    jumpBufferMs: Math.max(0, finiteOr(raw?.jumpBufferMs, DEFAULT_CONFIG.jumpBufferMs))
  };
}
