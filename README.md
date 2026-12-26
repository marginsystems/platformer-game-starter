# Skyhop Starter

A self-contained Three.js 3D floating-island platformer starter template built for OpenWeb Arcade and Breeze. Features sunlit procedural PBR islands, tight 3D platformer physics (coyote time, jump buffering, variable jump height, double jump, moving platforms), 3 handcrafted stages, procedural Web Audio SFX, touch controls, and zero external runtime URLs.

## Commands

```bash
npm ci              # Install dependencies
npm run dev         # Start Vite dev server
npm run typecheck   # Strict TypeScript check
npm test            # Run pure simulation unit tests (node --test)
npm run build       # Build static bundle into dist/ (relative ./ paths)
npm run settings    # Inspect or update game.json tuning values
npm start           # Serve dist/ on HOST (127.0.0.1) and PORT (4173)
```

## Architecture

- `game.json` - Tunable game title, sky palette, gravity, movement, jump, and input feel settings.
- `index.html` - Self-contained viewport layout, minimal glassmorphic HUD, overlays, and touch pad.
- `vite.config.ts` - Vite config with `base: "./"` for portable OpenWeb Arcade hosting.
- `serve.mjs` - Zero-dependency static HTTP server for `dist/`.
- `settings.mjs` - CLI utility to inspect or edit `game.json` (`npm run settings -- --set moveSpeed=9.2`).
- `src/config.ts` - Typed config schema (`GameConfig`) and safe parser (`parseConfig`).
- `src/levels.ts` - Pure level definitions (`STAGES`), platform motion sampler, shards, jump pads, checkpoints, and goal portals.
- `src/sim.ts` - Pure deterministic platformer physics and game-state engine (no Three.js or DOM imports).
- `src/scene.ts` - Three.js sunlit sky dome, procedural canvas textures, floating islands, articulated runner, particles, and follow camera.
- `src/audio.ts` - Procedural Web Audio synthesizer respecting `?mute=1` and `localStorage['rainline.audio']`.
- `src/hud.ts` - Corner HUD synchronization, start/pause/clear/victory overlays, and mobile touch bindings.
- `src/main.ts` - Input handling, game loop, `window.OWA?.score?.(...)` reporting, and `window.__GAME_DEBUG__`.
- `test/sim.test.ts` - Fast unit tests verifying movement, coyote time, jump buffering, double jump, moving platforms, shards, checkpoints, and progression.
- `test/browser-smoke.mjs` - Muted Chrome CDP playability check and 1280x720 `cover.png` screenshot capture.

## Extension Recipes

- **Add a new stage**: Append a `StageDef` entry to `STAGES` in `src/levels.ts`. Platform `pos` is `[centerX, topY, centerZ]`, and moving platforms only need a `motion: { axis, amplitude, speed, phase }` object.
- **Tune feel or palette**: Edit `game.json` directly or run `npm run settings -- --set gravity=30 --set sky.top=#0ea5e9`.
- **Add a new gameplay mechanic (e.g., dash or crumbling platforms)**: Add the state fields and pure transition rule in `src/sim.ts`, emit a new `SimEventType`, map a Web Audio sound in `src/audio.ts`, spawn particles in `src/scene.ts`, and add a unit test in `test/sim.test.ts`.
- **Customize visuals or character**: Edit procedural canvas textures (`makeGrassTexture`, `makeStoneTexture`, `makeMovingDeckTexture`) or `buildPlayerCharacter()` in `src/scene.ts`.
