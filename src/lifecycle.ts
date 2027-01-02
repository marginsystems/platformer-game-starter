export interface LifecycleEventLike {
  preventDefault?: () => void;
  persisted?: boolean;
}

export type LifecycleEventListener = (event: LifecycleEventLike) => void;

export interface LifecycleWindowLike {
  requestAnimationFrame(callback: (time: number) => void): number;
  cancelAnimationFrame(handle: number): void;
  addEventListener(type: string, listener: LifecycleEventListener): void;
  removeEventListener(type: string, listener: LifecycleEventListener): void;
}

export interface LifecycleDocumentLike {
  readonly hidden: boolean;
  addEventListener(type: string, listener: LifecycleEventListener): void;
  removeEventListener(type: string, listener: LifecycleEventListener): void;
}

export interface LifecycleCanvasLike {
  addEventListener(type: string, listener: LifecycleEventListener): void;
  removeEventListener(type: string, listener: LifecycleEventListener): void;
}

export interface FrameLifecycleOptions {
  window: LifecycleWindowLike;
  document: LifecycleDocumentLike;
  canvas: LifecycleCanvasLike;
  onFrame: (dt: number, now: number) => void;
  onDispose: () => void;
  onPause?: () => void;
  onResume?: () => void;
  onContextLost?: () => void;
  onContextRestored?: () => void;
  minDt?: number;
  maxDt?: number;
  defaultDt?: number;
}

export class FrameLifecycleController {
  private readonly minDt: number;
  private readonly maxDt: number;
  private readonly defaultDt: number;

  private rafId: number | null = null;
  private lastFrameTime: number | null = null;
  private running = false;
  private contextLost = false;
  private pageHidden = false;
  private disposed = false;
  private listenersBound = false;

  constructor(private readonly options: FrameLifecycleOptions) {
    this.minDt = options.minDt ?? 0.001;
    this.maxDt = options.maxDt ?? 0.05;
    this.defaultDt = options.defaultDt ?? 1 / 60;
  }

  public start(): void {
    if (this.disposed || this.running) return;
    this.running = true;
    this.bindListeners();
    this.resumeIfReady();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.running = false;
    this.pauseLoop();
    this.unbindListeners();
    this.options.onDispose();
  }

  public getRafId(): number | null {
    return this.rafId;
  }

  public isContextLost(): boolean {
    return this.contextLost;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public isPaused(): boolean {
    return !this.canRunFrame();
  }

  private canRunFrame(): boolean {
    return (
      this.running &&
      !this.disposed &&
      !this.contextLost &&
      !this.pageHidden &&
      !this.options.document.hidden
    );
  }

  private bindListeners(): void {
    if (this.listenersBound) return;
    this.listenersBound = true;
    this.options.document.addEventListener("visibilitychange", this.handleVisibilityChange);
    this.options.window.addEventListener("pagehide", this.handlePageHide);
    this.options.window.addEventListener("pageshow", this.handlePageShow);
    this.options.canvas.addEventListener("webglcontextlost", this.handleContextLost);
    this.options.canvas.addEventListener("webglcontextrestored", this.handleContextRestored);
  }

  private unbindListeners(): void {
    if (!this.listenersBound) return;
    this.listenersBound = false;
    this.options.document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    this.options.window.removeEventListener("pagehide", this.handlePageHide);
    this.options.window.removeEventListener("pageshow", this.handlePageShow);
    this.options.canvas.removeEventListener("webglcontextlost", this.handleContextLost);
    this.options.canvas.removeEventListener("webglcontextrestored", this.handleContextRestored);
  }

  private pauseLoop(): void {
    if (this.rafId !== null) {
      this.options.window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.lastFrameTime = null;
  }

  private resumeIfReady(notifyResume = false): void {
    if (!this.canRunFrame() || this.rafId !== null) return;
    this.lastFrameTime = null;
    this.scheduleNextFrame();
    if (notifyResume) {
      this.options.onResume?.();
    }
  }

  private scheduleNextFrame(): void {
    if (this.rafId !== null || !this.canRunFrame()) return;
    this.rafId = this.options.window.requestAnimationFrame(this.handleAnimationFrame);
  }

  private readonly handleAnimationFrame = (now: number): void => {
    this.rafId = null;
    if (!this.canRunFrame()) return;

    const dt =
      this.lastFrameTime === null
        ? this.defaultDt
        : Math.min(this.maxDt, Math.max(this.minDt, (now - this.lastFrameTime) / 1000));
    this.lastFrameTime = now;

    this.options.onFrame(dt, now);

    if (this.canRunFrame() && this.rafId === null) {
      this.scheduleNextFrame();
    }
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.disposed) return;
    if (this.options.document.hidden) {
      this.pauseLoop();
      this.options.onPause?.();
    } else {
      this.pageHidden = false;
      this.resumeIfReady(true);
    }
  };

  private readonly handleContextLost = (event: LifecycleEventLike): void => {
    event.preventDefault?.();
    if (this.disposed) return;
    this.contextLost = true;
    this.pauseLoop();
    this.options.onPause?.();
    this.options.onContextLost?.();
  };

  private readonly handleContextRestored = (): void => {
    if (this.disposed) return;
    this.contextLost = false;
    this.options.onContextRestored?.();
    this.resumeIfReady(true);
  };

  private readonly handlePageHide = (event: LifecycleEventLike): void => {
    if (this.disposed) return;
    if (event.persisted) {
      this.pageHidden = true;
      this.pauseLoop();
      this.options.onPause?.();
      return;
    }
    this.dispose();
  };

  private readonly handlePageShow = (): void => {
    if (this.disposed) return;
    this.pageHidden = false;
    this.resumeIfReady(true);
  };
}

export interface DisposableLike {
  dispose(): void;
}

export interface WebGLLoseContextExtLike {
  loseContext(): void;
}

export interface WebGLContextLike {
  getExtension(name: string): unknown;
  isContextLost?: () => boolean;
}

export interface RendererLike {
  dispose(): void;
  getContext(): WebGLContextLike | null;
}

export interface SceneObjectLike {
  geometry?: DisposableLike;
  material?: unknown;
  shadow?: { map?: DisposableLike | null } | null;
  isLight?: boolean;
  isInstancedMesh?: boolean;
  dispose?: () => void;
}

export interface SceneLike {
  background?: unknown;
  environment?: unknown;
  traverse(callback: (object: unknown) => void): void;
  clear(): void;
}

export interface DisposeSceneOptions {
  extraGeometries?: readonly unknown[];
  extraMaterials?: readonly unknown[];
  extraTextures?: readonly unknown[];
}

function isDisposableLike(value: unknown): value is DisposableLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { dispose?: unknown }).dispose === "function"
  );
}

function isTextureLike(value: unknown): value is DisposableLike {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { isTexture?: unknown }).isTexture === true &&
    typeof (value as { dispose?: unknown }).dispose === "function"
  );
}

function isMaterialLike(
  value: unknown
): value is Record<string, unknown> & DisposableLike {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { isMaterial?: unknown }).isMaterial === true &&
    typeof (value as { dispose?: unknown }).dispose === "function"
  );
}

function collectTexturesFromValue(value: unknown, textures: Set<DisposableLike>): void {
  if (isTextureLike(value)) {
    textures.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isTextureLike(item)) {
        textures.add(item);
      }
    }
  }
}

function collectMaterialAndTextures(
  candidate: unknown,
  materials: Set<DisposableLike>,
  textures: Set<DisposableLike>
): void {
  if (!isMaterialLike(candidate)) return;
  if (materials.has(candidate)) return;
  materials.add(candidate);

  for (const val of Object.values(candidate)) {
    collectTexturesFromValue(val, textures);
  }

  const uniforms = candidate.uniforms;
  if (typeof uniforms === "object" && uniforms !== null) {
    for (const uniform of Object.values(uniforms as Record<string, unknown>)) {
      if (typeof uniform === "object" && uniform !== null && "value" in uniform) {
        collectTexturesFromValue((uniform as { value: unknown }).value, textures);
      }
    }
  }
}

export function disposeThreeResources(
  scene: SceneLike,
  renderer: RendererLike,
  options?: DisposeSceneOptions
): void {
  const geometries = new Set<DisposableLike>();
  const materials = new Set<DisposableLike>();
  const textures = new Set<DisposableLike>();
  const instancedMeshes = new Set<DisposableLike>();
  const lights = new Set<DisposableLike>();
  const shadowMaps = new Set<DisposableLike>();

  collectTexturesFromValue(scene.background, textures);
  collectTexturesFromValue(scene.environment, textures);

  scene.traverse((rawObj) => {
    if (typeof rawObj !== "object" || rawObj === null) return;
    const obj = rawObj as SceneObjectLike;
    if (obj.geometry && typeof obj.geometry.dispose === "function") {
      geometries.add(obj.geometry);
    }
    if (obj.material) {
      if (Array.isArray(obj.material)) {
        for (const mat of obj.material) {
          collectMaterialAndTextures(mat, materials, textures);
        }
      } else {
        collectMaterialAndTextures(obj.material, materials, textures);
      }
    }
    if (obj.isInstancedMesh && typeof obj.dispose === "function") {
      instancedMeshes.add(obj as DisposableLike);
    }
    if (obj.isLight && typeof obj.dispose === "function") {
      lights.add(obj as DisposableLike);
    } else if (obj.shadow?.map && typeof obj.shadow.map.dispose === "function") {
      shadowMaps.add(obj.shadow.map);
    }
  });

  if (options?.extraGeometries) {
    for (const geo of options.extraGeometries) {
      if (isDisposableLike(geo)) {
        geometries.add(geo);
      }
    }
  }
  if (options?.extraMaterials) {
    for (const mat of options.extraMaterials) {
      collectMaterialAndTextures(mat, materials, textures);
    }
  }
  if (options?.extraTextures) {
    for (const tex of options.extraTextures) {
      collectTexturesFromValue(tex, textures);
    }
  }

  for (const inst of instancedMeshes) {
    inst.dispose();
  }
  for (const geo of geometries) {
    geo.dispose();
  }
  for (const tex of textures) {
    tex.dispose();
  }
  for (const mat of materials) {
    mat.dispose();
  }
  for (const light of lights) {
    light.dispose();
  }
  for (const shadowMap of shadowMaps) {
    shadowMap.dispose();
  }

  if (isTextureLike(scene.background)) {
    scene.background = null;
  }
  if (isTextureLike(scene.environment)) {
    scene.environment = null;
  }
  scene.clear();

  renderer.dispose();

  try {
    const gl = renderer.getContext();
    if (gl && (!gl.isContextLost || !gl.isContextLost())) {
      const ext = gl.getExtension("WEBGL_lose_context") as
        | WebGLLoseContextExtLike
        | null
        | undefined;
      ext?.loseContext();
    }
  } catch {
    // Ignore WEBGL_lose_context errors during teardown
  }
}
