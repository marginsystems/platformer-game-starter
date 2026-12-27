import * as THREE from "three";

export interface MobileTierEnv {
  matchMedia?: (query: string) => { matches: boolean };
  maxTouchPoints?: number;
  userAgent?: string;
}

export interface RenderTierSettings {
  readonly mobile: boolean;
  readonly antialias: boolean;
  readonly maxPixelRatio: number;
  readonly shadowMapType: THREE.ShadowMapType;
  readonly shadowMapSize: number;
}

interface GlobalBrowserEnv {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: {
    maxTouchPoints?: number;
    userAgent?: string;
  };
}

const PHONE_UA_RE =
  /Android.*Mobile|iPhone|iPod|Windows Phone|BlackBerry|Opera Mini|IEMobile/i;

export const MOBILE_RENDER_SETTINGS: Readonly<RenderTierSettings> = Object.freeze({
  mobile: true,
  antialias: false,
  maxPixelRatio: 1.5,
  shadowMapType: THREE.PCFShadowMap,
  shadowMapSize: 1024
});

export const DESKTOP_RENDER_SETTINGS: Readonly<RenderTierSettings> = Object.freeze({
  mobile: false,
  antialias: true,
  maxPixelRatio: 2,
  shadowMapType: THREE.PCFSoftShadowMap,
  shadowMapSize: 2048
});

function readDefaultEnv(): MobileTierEnv {
  const g = globalThis as unknown as GlobalBrowserEnv;
  const matchMedia =
    typeof g.matchMedia === "function" ? (query: string) => g.matchMedia!(query) : undefined;
  const maxTouchPoints =
    typeof g.navigator?.maxTouchPoints === "number" ? g.navigator.maxTouchPoints : 0;
  const userAgent =
    typeof g.navigator?.userAgent === "string" ? g.navigator.userAgent : undefined;
  return { matchMedia, maxTouchPoints, userAgent };
}

export function isCoarsePointer(env?: MobileTierEnv): boolean {
  const resolved = env ?? readDefaultEnv();
  if (typeof resolved.matchMedia === "function") {
    try {
      return Boolean(resolved.matchMedia("(pointer: coarse)")?.matches);
    } catch {
      // Fall through to touch-point detection if matchMedia throws
    }
  }
  return typeof resolved.maxTouchPoints === "number" && resolved.maxTouchPoints > 0;
}

export function isMobileUserAgent(userAgent?: string): boolean {
  if (typeof userAgent !== "string" || userAgent.length === 0) {
    return false;
  }
  return PHONE_UA_RE.test(userAgent);
}

export function resolveRenderSettings(mobile: boolean): RenderTierSettings {
  return mobile ? MOBILE_RENDER_SETTINGS : DESKTOP_RENDER_SETTINGS;
}

export function detectMobileTier(env?: MobileTierEnv): RenderTierSettings {
  const resolved = env ?? readDefaultEnv();
  const mobile = isCoarsePointer(resolved) || isMobileUserAgent(resolved.userAgent);
  return resolveRenderSettings(mobile);
}

export function resolvePixelRatio(
  devicePixelRatio: number | undefined,
  maxPixelRatio: number
): number {
  const safeDpr =
    typeof devicePixelRatio === "number" &&
    Number.isFinite(devicePixelRatio) &&
    devicePixelRatio > 0
      ? devicePixelRatio
      : 1;
  return Math.min(safeDpr, maxPixelRatio);
}
