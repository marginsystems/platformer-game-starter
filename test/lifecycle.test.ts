import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import {
  FrameLifecycleController,
  disposeThreeResources,
  type LifecycleCanvasLike,
  type LifecycleDocumentLike,
  type LifecycleEventLike,
  type LifecycleEventListener,
  type LifecycleWindowLike
} from "../src/lifecycle.js";

class MockEventTarget {
  public readonly listeners = new Map<string, Set<LifecycleEventListener>>();
  public readonly registeredTypes: string[] = [];

  addEventListener(type: string, listener: LifecycleEventListener): void {
    this.registeredTypes.push(type);
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: LifecycleEventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event: LifecycleEventLike = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      listener(event);
    }
  }

  listenerCount(type?: string): number {
    if (type !== undefined) {
      return this.listeners.get(type)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }
}

class MockWindow extends MockEventTarget implements LifecycleWindowLike {
  private nextRafId = 1;
  public readonly pendingRafs = new Map<number, (time: number) => void>();
  public rafCalls = 0;
  public cancelCalls = 0;

  requestAnimationFrame(callback: (time: number) => void): number {
    this.rafCalls += 1;
    const id = this.nextRafId++;
    this.pendingRafs.set(id, callback);
    return id;
  }

  cancelAnimationFrame(handle: number): void {
    this.cancelCalls += 1;
    this.pendingRafs.delete(handle);
  }

  flushNextFrame(now: number): number {
    const entries = [...this.pendingRafs.entries()];
    assert.ok(entries.length <= 1, `expected at most 1 queued RAF, found ${entries.length}`);
    if (entries.length === 0) return 0;
    const [id, cb] = entries[0];
    this.pendingRafs.delete(id);
    cb(now);
    return 1;
  }
}

class MockDocument extends MockEventTarget implements LifecycleDocumentLike {
  public hidden = false;
}

class MockCanvas extends MockEventTarget implements LifecycleCanvasLike {}

function createHarness(initialHidden = false) {
  const win = new MockWindow();
  const doc = new MockDocument();
  doc.hidden = initialHidden;
  const canvas = new MockCanvas();

  const frameDts: number[] = [];
  let pauseCount = 0;
  let resumeCount = 0;
  let disposeCount = 0;
  let contextLostCount = 0;
  let contextRestoredCount = 0;
  let onFrameHook: ((dt: number, now: number) => void) | null = null;

  const controller = new FrameLifecycleController({
    window: win,
    document: doc,
    canvas,
    onFrame: (dt, now) => {
      frameDts.push(dt);
      onFrameHook?.(dt, now);
    },
    onPause: () => {
      pauseCount += 1;
    },
    onResume: () => {
      resumeCount += 1;
    },
    onDispose: () => {
      disposeCount += 1;
    },
    onContextLost: () => {
      contextLostCount += 1;
    },
    onContextRestored: () => {
      contextRestoredCount += 1;
    }
  });

  return {
    win,
    doc,
    canvas,
    controller,
    frameDts,
    get pauseCount() {
      return pauseCount;
    },
    get resumeCount() {
      return resumeCount;
    },
    get disposeCount() {
      return disposeCount;
    },
    get contextLostCount() {
      return contextLostCount;
    },
    get contextRestoredCount() {
      return contextRestoredCount;
    },
    setOnFrameHook(fn: ((dt: number, now: number) => void) | null) {
      onFrameHook = fn;
    }
  };
}

test("single-RAF lifecycle pauses on hidden tab, resets dt clock on resume, and never stacks duplicate RAF chains", () => {
  const h = createHarness(false);
  h.controller.start();
  // Calling start() again is idempotent
  h.controller.start();

  // Never attaches beforeunload (preserves bfcache)
  assert.equal(h.win.registeredTypes.includes("beforeunload"), false);
  assert.equal(h.win.pendingRafs.size, 1);
  assert.notEqual(h.controller.getRafId(), null);

  // Two normal frames
  assert.equal(h.win.flushNextFrame(1000), 1);
  assert.equal(h.win.flushNextFrame(1016), 1);
  assert.equal(h.frameDts.length, 2);
  assert.ok(Math.abs(h.frameDts[0] - 1 / 60) < 1e-6);
  assert.ok(Math.abs(h.frameDts[1] - 0.016) < 1e-6);
  assert.equal(h.win.pendingRafs.size, 1);

  // Hide tab -> cancels pending RAF and does not step while hidden
  h.doc.hidden = true;
  h.doc.dispatch("visibilitychange");
  assert.equal(h.controller.getRafId(), null);
  assert.equal(h.win.pendingRafs.size, 0);
  assert.equal(h.pauseCount, 1);
  assert.equal(h.win.flushNextFrame(5000), 0);
  assert.equal(h.frameDts.length, 2);

  // Show tab after 10 seconds -> schedules ONE RAF and resets dt (no jump!)
  h.doc.hidden = false;
  h.doc.dispatch("visibilitychange");
  // Redundant visible event must NOT schedule a second RAF
  h.doc.dispatch("visibilitychange");
  assert.equal(h.win.pendingRafs.size, 1);
  assert.notEqual(h.controller.getRafId(), null);

  assert.equal(h.win.flushNextFrame(11016), 1);
  assert.equal(h.frameDts.length, 3);
  assert.ok(
    Math.abs(h.frameDts[2] - 1 / 60) < 1e-6,
    `expected reset frame dt (~0.0167), got ${h.frameDts[2]}`
  );
  assert.equal(h.win.pendingRafs.size, 1);

  // Rapid repeated hide/show cycles never stack duplicate RAFs
  for (let i = 0; i < 6; i++) {
    h.doc.hidden = true;
    h.doc.dispatch("visibilitychange");
    assert.equal(h.win.pendingRafs.size, 0);
    h.doc.hidden = false;
    h.doc.dispatch("visibilitychange");
    assert.equal(h.win.pendingRafs.size, 1);
  }
  assert.equal(h.win.flushNextFrame(12000), 1);
  assert.equal(h.win.pendingRafs.size, 1);
});

test("starting while document is already hidden defers RAF until tab becomes visible", () => {
  const h = createHarness(true);
  h.controller.start();

  assert.equal(h.controller.getRafId(), null);
  assert.equal(h.win.pendingRafs.size, 0);
  assert.equal(h.controller.isPaused(), true);

  h.doc.hidden = false;
  h.doc.dispatch("visibilitychange");
  assert.equal(h.win.pendingRafs.size, 1);
  assert.equal(h.controller.isPaused(), false);
  assert.equal(h.win.flushNextFrame(100), 1);
  assert.equal(h.frameDts.length, 1);
});

test("webglcontextlost prevents default, pauses RAF, and webglcontextrestored resumes cleanly when visible", () => {
  const h = createHarness(false);
  h.controller.start();
  h.win.flushNextFrame(100);
  assert.equal(h.win.pendingRafs.size, 1);

  let prevented = false;
  h.canvas.dispatch("webglcontextlost", {
    preventDefault: () => {
      prevented = true;
    }
  });
  assert.equal(prevented, true, "webglcontextlost must call event.preventDefault()");
  assert.equal(h.controller.isContextLost(), true);
  assert.equal(h.controller.getRafId(), null);
  assert.equal(h.win.pendingRafs.size, 0);
  assert.equal(h.contextLostCount, 1);

  // Visibility toggle while context is still lost must NOT resume RAF
  h.doc.hidden = true;
  h.doc.dispatch("visibilitychange");
  h.doc.hidden = false;
  h.doc.dispatch("visibilitychange");
  assert.equal(h.win.pendingRafs.size, 0);

  // Context restored while visible -> clears flag, resets clock, schedules ONE RAF
  h.canvas.dispatch("webglcontextrestored");
  assert.equal(h.controller.isContextLost(), false);
  assert.equal(h.contextRestoredCount, 1);
  assert.equal(h.win.pendingRafs.size, 1);

  // Next frame uses reset default dt, not elapsed time during loss
  h.win.flushNextFrame(99000);
  assert.ok(Math.abs(h.frameDts[h.frameDts.length - 1] - 1 / 60) < 1e-6);

  // Context lost and then restored while document is hidden waits for visibility
  h.canvas.dispatch("webglcontextlost", { preventDefault: () => {} });
  h.doc.hidden = true;
  h.doc.dispatch("visibilitychange");
  h.canvas.dispatch("webglcontextrestored");
  assert.equal(h.controller.isContextLost(), false);
  assert.equal(h.win.pendingRafs.size, 0, "does not resume while tab is hidden");

  h.doc.hidden = false;
  h.doc.dispatch("visibilitychange");
  assert.equal(h.win.pendingRafs.size, 1, "resumes once tab becomes visible again");
});

test("bfcache pagehide(persisted: true) preserves resources and pageshow resumes without duplicate RAF", () => {
  const h = createHarness(false);
  h.controller.start();
  h.win.flushNextFrame(100);
  assert.equal(h.win.pendingRafs.size, 1);

  // Enter bfcache
  h.win.dispatch("pagehide", { persisted: true });
  assert.equal(h.disposeCount, 0, "persisted pagehide must NOT dispose");
  assert.equal(h.controller.isDisposed(), false);
  assert.equal(h.controller.getRafId(), null);
  assert.equal(h.win.pendingRafs.size, 0);

  // Restore from bfcache via pageshow followed by visibilitychange
  h.win.dispatch("pageshow", { persisted: true });
  assert.equal(h.win.pendingRafs.size, 1);
  h.doc.dispatch("visibilitychange");
  assert.equal(h.win.pendingRafs.size, 1, "pageshow + visibilitychange must keep single RAF");

  // Clock was reset so no dt spike after bfcache restore
  h.win.flushNextFrame(50000);
  assert.ok(Math.abs(h.frameDts[h.frameDts.length - 1] - 1 / 60) < 1e-6);
});

test("non-persisted pagehide(persisted: false) tears down idempotently and removes all listeners", () => {
  const h = createHarness(false);
  h.controller.start();
  assert.equal(h.win.pendingRafs.size, 1);

  // Non-persisted pagehide triggers permanent disposal
  h.win.dispatch("pagehide", { persisted: false });
  assert.equal(h.controller.isDisposed(), true);
  assert.equal(h.disposeCount, 1);
  assert.equal(h.controller.getRafId(), null);
  assert.equal(h.win.pendingRafs.size, 0);

  // All event listeners removed
  assert.equal(h.win.listenerCount(), 0);
  assert.equal(h.doc.listenerCount(), 0);
  assert.equal(h.canvas.listenerCount(), 0);

  // Idempotent: repeated pagehide / dispose / pageshow / context restore do nothing
  h.win.dispatch("pagehide", { persisted: false });
  h.win.dispatch("pageshow", { persisted: true });
  h.doc.dispatch("visibilitychange");
  h.canvas.dispatch("webglcontextrestored");
  h.controller.dispose();
  h.controller.start();
  assert.equal(h.disposeCount, 1);
  assert.equal(h.win.pendingRafs.size, 0);
});

test("disposing inside onFrame does not reschedule another RAF", () => {
  const h = createHarness(false);
  h.setOnFrameHook(() => {
    h.controller.dispose();
  });
  h.controller.start();
  assert.equal(h.win.flushNextFrame(100), 1);
  assert.equal(h.controller.isDisposed(), true);
  assert.equal(h.controller.getRafId(), null);
  assert.equal(h.win.pendingRafs.size, 0);
});

test("disposeThreeResources deduplicates geometries, materials, textures, env, lights, and calls renderer.dispose + WEBGL_lose_context", () => {
  const scene = new THREE.Scene();

  const counts = {
    sharedGeo: 0,
    uniqueGeo: 0,
    sharedMat: 0,
    shaderMat: 0,
    extraMat: 0,
    sharedTex: 0,
    uniformTex: 0,
    envTex: 0,
    bgTex: 0,
    extraTex: 0,
    lightShadowMap: 0,
    rendererDispose: 0,
    loseContext: 0
  };

  const track = <T extends { dispose: () => void }>(obj: T, key: keyof typeof counts): T => {
    const orig = obj.dispose.bind(obj);
    obj.dispose = () => {
      counts[key] += 1;
      orig();
    };
    return obj;
  };

  const sharedGeo = track(new THREE.BoxGeometry(1, 1, 1), "sharedGeo");
  const uniqueGeo = track(new THREE.SphereGeometry(1, 8, 8), "uniqueGeo");

  const sharedTex = track(new THREE.DataTexture(new Uint8Array(4), 1, 1), "sharedTex");
  const uniformTex = track(new THREE.DataTexture(new Uint8Array(4), 1, 1), "uniformTex");
  const envTex = track(new THREE.DataTexture(new Uint8Array(4), 1, 1), "envTex");
  const bgTex = track(new THREE.DataTexture(new Uint8Array(4), 1, 1), "bgTex");
  const extraTex = track(new THREE.DataTexture(new Uint8Array(4), 1, 1), "extraTex");

  const sharedMat = track(
    new THREE.MeshStandardMaterial({ map: sharedTex }),
    "sharedMat"
  );
  const shaderMat = track(
    new THREE.ShaderMaterial({
      uniforms: { uTex: { value: uniformTex } }
    }),
    "shaderMat"
  );
  // Material owned by scene class but not currently attached to any mesh
  const extraMat = track(
    new THREE.MeshStandardMaterial({ map: extraTex }),
    "extraMat"
  );

  // Two meshes share sharedGeo and sharedMat; one has multi-material array
  const meshA = new THREE.Mesh(sharedGeo, sharedMat);
  const meshB = new THREE.Mesh(sharedGeo, [sharedMat, shaderMat]);
  const meshC = new THREE.Mesh(uniqueGeo, shaderMat);
  scene.add(meshA, meshB, meshC);

  scene.environment = envTex;
  scene.background = bgTex;

  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.shadow.map = {
    dispose: () => {
      counts.lightShadowMap += 1;
    }
  } as unknown as THREE.WebGLRenderTarget;
  scene.add(sun);

  const renderer = {
    dispose: () => {
      counts.rendererDispose += 1;
    },
    getContext: () => ({
      isContextLost: () => false,
      getExtension: (name: string) =>
        name === "WEBGL_lose_context"
          ? {
              loseContext: () => {
                counts.loseContext += 1;
              }
            }
          : null
    })
  };

  disposeThreeResources(scene, renderer, {
    extraMaterials: [sharedMat, extraMat],
    extraTextures: [sharedTex, extraTex]
  });

  // Every unique GPU resource disposed exactly ONCE
  assert.equal(counts.sharedGeo, 1);
  assert.equal(counts.uniqueGeo, 1);
  assert.equal(counts.sharedMat, 1);
  assert.equal(counts.shaderMat, 1);
  assert.equal(counts.extraMat, 1);
  assert.equal(counts.sharedTex, 1);
  assert.equal(counts.uniformTex, 1);
  assert.equal(counts.envTex, 1);
  assert.equal(counts.bgTex, 1);
  assert.equal(counts.extraTex, 1);
  assert.equal(counts.lightShadowMap, 1);
  assert.equal(counts.rendererDispose, 1);
  assert.equal(counts.loseContext, 1);

  assert.equal(scene.children.length, 0);
  assert.equal(scene.environment, null);
  assert.equal(scene.background, null);
});

test("disposeThreeResources handles already-lost contexts and throwing WEBGL_lose_context safely", () => {
  const sceneA = new THREE.Scene();
  let loseCalled = 0;
  let rendererDisposeCalled = 0;

  disposeThreeResources(sceneA, {
    dispose: () => {
      rendererDisposeCalled += 1;
    },
    getContext: () => ({
      isContextLost: () => true,
      getExtension: () => ({
        loseContext: () => {
          loseCalled += 1;
        }
      })
    })
  });
  assert.equal(rendererDisposeCalled, 1);
  assert.equal(loseCalled, 0, "skips loseContext when context is already lost");

  // Throwing loseContext must not propagate out of teardown
  const sceneB = new THREE.Scene();
  assert.doesNotThrow(() => {
    disposeThreeResources(sceneB, {
      dispose: () => {},
      getContext: () => ({
        isContextLost: () => false,
        getExtension: () => ({
          loseContext: () => {
            throw new Error("context already torn down");
          }
        })
      })
    });
  });
});

test("FrameLifecycleController fires onResume on visibility, bfcache, and context-restore transitions without duplicates", () => {
  const h = createHarness(false);
  h.controller.start();
  assert.equal(h.resumeCount, 0, "initial start() does not fire onResume");

  // Hide -> show fires onResume once; redundant visibilitychange does not duplicate
  h.doc.hidden = true;
  h.doc.dispatch("visibilitychange");
  h.doc.hidden = false;
  h.doc.dispatch("visibilitychange");
  h.doc.dispatch("visibilitychange");
  assert.equal(h.resumeCount, 1);

  // bfcache pagehide(persisted: true) -> pageshow + visibilitychange fires onResume once
  h.win.dispatch("pagehide", { persisted: true });
  h.win.dispatch("pageshow", { persisted: true });
  h.doc.dispatch("visibilitychange");
  assert.equal(h.resumeCount, 2);

  // webglcontextlost -> webglcontextrestored while visible fires onResume once
  h.canvas.dispatch("webglcontextlost", { preventDefault: () => {} });
  h.canvas.dispatch("webglcontextrestored");
  assert.equal(h.resumeCount, 3);

  // webglcontextrestored while hidden waits until tab is visible again
  h.canvas.dispatch("webglcontextlost", { preventDefault: () => {} });
  h.doc.hidden = true;
  h.doc.dispatch("visibilitychange");
  h.canvas.dispatch("webglcontextrestored");
  assert.equal(h.resumeCount, 3, "does not fire onResume while hidden");

  h.doc.hidden = false;
  h.doc.dispatch("visibilitychange");
  assert.equal(h.resumeCount, 4);
});

test("disposeThreeResources disposes InstancedMesh instances and extraGeometries exactly once", () => {
  const scene = new THREE.Scene();
  const counts = {
    instDispose: 0,
    instGeo: 0,
    instMat: 0,
    extraGeo: 0
  };

  const track = <T extends { dispose: () => void }>(obj: T, key: keyof typeof counts): T => {
    const orig = obj.dispose.bind(obj);
    obj.dispose = () => {
      counts[key] += 1;
      orig();
    };
    return obj;
  };

  const instGeo = track(new THREE.OctahedronGeometry(0.4, 0), "instGeo");
  const instMat = track(new THREE.MeshBasicMaterial({ color: 0xffffff }), "instMat");
  const instMesh = track(new THREE.InstancedMesh(instGeo, instMat, 8), "instDispose");
  const extraGeo = track(new THREE.ConeGeometry(0.5, 1, 6), "extraGeo");
  scene.add(instMesh);

  disposeThreeResources(
    scene,
    {
      dispose: () => {},
      getContext: () => null
    },
    {
      extraGeometries: [instGeo, extraGeo]
    }
  );

  assert.equal(counts.instDispose, 1, "InstancedMesh.dispose() called once");
  assert.equal(counts.instGeo, 1, "shared InstancedMesh geometry disposed once");
  assert.equal(counts.instMat, 1, "InstancedMesh material disposed once");
  assert.equal(counts.extraGeo, 1, "extraGeometry disposed once");
});
