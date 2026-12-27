import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import {
  DESKTOP_RENDER_SETTINGS,
  MOBILE_RENDER_SETTINGS,
  detectMobileTier,
  isCoarsePointer,
  resolvePixelRatio,
  resolveRenderSettings
} from "../src/mobile-tier.js";

test("isCoarsePointer detects coarse pointer media query and respects fine-pointer touchscreen laptops", () => {
  assert.equal(
    isCoarsePointer({
      matchMedia: (q) => ({ matches: q === "(pointer: coarse)" }),
      maxTouchPoints: 5
    }),
    true
  );

  // Hybrid desktop laptop: primary pointer is fine even though touch points > 0
  assert.equal(
    isCoarsePointer({
      matchMedia: (q) => ({ matches: q === "(pointer: fine)" }),
      maxTouchPoints: 10
    }),
    false
  );

  // Fallback when matchMedia is absent or throws
  assert.equal(isCoarsePointer({ maxTouchPoints: 5 }), true);
  assert.equal(isCoarsePointer({ maxTouchPoints: 0 }), false);
  assert.equal(
    isCoarsePointer({
      matchMedia: () => {
        throw new Error("matchMedia unavailable");
      },
      maxTouchPoints: 2
    }),
    true
  );

  // Default headless Node environment resolves safely to false
  assert.equal(isCoarsePointer(), false);
});

test("detectMobileTier returns phone settings for coarse-pointer and phone UAs", () => {
  const coarsePhone = detectMobileTier({
    matchMedia: (q) => ({ matches: q === "(pointer: coarse)" }),
    maxTouchPoints: 5
  });
  assert.deepEqual(coarsePhone, {
    mobile: true,
    antialias: false,
    maxPixelRatio: 1.5,
    shadowMapType: THREE.PCFShadowMap,
    shadowMapSize: 1024
  });
  assert.equal(coarsePhone, MOBILE_RENDER_SETTINGS);

  const iphoneUaFallback = detectMobileTier({
    matchMedia: () => ({ matches: false }),
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1"
  });
  assert.deepEqual(iphoneUaFallback, MOBILE_RENDER_SETTINGS);

  const androidPhoneUa = detectMobileTier({
    matchMedia: () => ({ matches: false }),
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36"
  });
  assert.deepEqual(androidPhoneUa, MOBILE_RENDER_SETTINGS);
});

test("detectMobileTier keeps desktop render settings unchanged", () => {
  const desktop = detectMobileTier({
    matchMedia: () => ({ matches: false }),
    maxTouchPoints: 0,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
  });
  assert.deepEqual(desktop, {
    mobile: false,
    antialias: true,
    maxPixelRatio: 2,
    shadowMapType: THREE.PCFSoftShadowMap,
    shadowMapSize: 2048
  });
  assert.equal(desktop, DESKTOP_RENDER_SETTINGS);

  const touchDesktop = detectMobileTier({
    matchMedia: () => ({ matches: false }),
    maxTouchPoints: 10,
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"
  });
  assert.deepEqual(touchDesktop, DESKTOP_RENDER_SETTINGS);

  assert.equal(resolveRenderSettings(true), MOBILE_RENDER_SETTINGS);
  assert.equal(resolveRenderSettings(false), DESKTOP_RENDER_SETTINGS);
});

test("resolvePixelRatio clamps DPR to tier cap and sanitizes invalid values", () => {
  // Phone cap (1.5)
  assert.equal(resolvePixelRatio(3, MOBILE_RENDER_SETTINGS.maxPixelRatio), 1.5);
  assert.equal(resolvePixelRatio(2, MOBILE_RENDER_SETTINGS.maxPixelRatio), 1.5);
  assert.equal(resolvePixelRatio(1.25, MOBILE_RENDER_SETTINGS.maxPixelRatio), 1.25);
  assert.equal(resolvePixelRatio(1, MOBILE_RENDER_SETTINGS.maxPixelRatio), 1);

  // Desktop cap (2)
  assert.equal(resolvePixelRatio(3, DESKTOP_RENDER_SETTINGS.maxPixelRatio), 2);
  assert.equal(resolvePixelRatio(2, DESKTOP_RENDER_SETTINGS.maxPixelRatio), 2);
  assert.equal(resolvePixelRatio(1, DESKTOP_RENDER_SETTINGS.maxPixelRatio), 1);

  // Invalid / fallback values
  assert.equal(resolvePixelRatio(undefined, MOBILE_RENDER_SETTINGS.maxPixelRatio), 1);
  assert.equal(resolvePixelRatio(0, DESKTOP_RENDER_SETTINGS.maxPixelRatio), 1);
  assert.equal(resolvePixelRatio(-2, DESKTOP_RENDER_SETTINGS.maxPixelRatio), 1);
  assert.equal(resolvePixelRatio(Number.NaN, MOBILE_RENDER_SETTINGS.maxPixelRatio), 1);
});
