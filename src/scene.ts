import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import type { GameConfig } from "./config.js";
import type { PlatformDef, StageDef } from "./levels.js";
import { disposeThreeResources } from "./lifecycle.js";
import {
  BASE_CAMERA_FOV,
  MAX_PORTRAIT_CAMERA_FOV,
  detectMobileTier,
  resolveCameraFov,
  resolvePixelRatio,
  type RenderTierSettings
} from "./mobile-tier.js";
import { getCurrentStage, type SimEvent, type SimState } from "./sim.js";

export { BASE_CAMERA_FOV, MAX_PORTRAIT_CAMERA_FOV, resolveCameraFov };

const CLOUD_CLUSTER_COUNT = 24;
const CLOUD_PUFF_COUNT = 96;
const PARTICLE_POOL_SIZE = 84;

export function freezeStaticObject(obj: THREE.Object3D): void {
  obj.updateMatrix();
  obj.matrixAutoUpdate = false;
}

export function freezeStaticSubtree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    obj.updateMatrix();
    obj.matrixAutoUpdate = false;
  });
}

function freezeStaticLeaf(obj: THREE.Object3D): void {
  obj.updateMatrix();
  obj.matrixAutoUpdate = false;
  obj.matrixWorldAutoUpdate = true;
  obj.updateMatrixWorld(true);
  obj.matrixWorldAutoUpdate = false;
}

/**
 * Freezes local matrices for static platforms (def.motion === undefined) and
 * keeps matrixAutoUpdate enabled for moving platforms.
 * Returns true when the platform is static and frozen, false when dynamic.
 */
export function configurePlatformMatrixPolicy(
  group: THREE.Group,
  def: Pick<PlatformDef, "motion">
): boolean {
  if (def.motion !== undefined) {
    group.matrixAutoUpdate = true;
    return false;
  }
  freezeStaticSubtree(group);
  return true;
}

export function patchInstancedParticleShader(shader: {
  vertexShader: string;
  fragmentShader: string;
}): void {
  const vertCommonAnchor = "#include <common>";
  const vertBeginAnchor = "#include <begin_vertex>";
  const fragCommonAnchor = "#include <common>";
  const fragColorAnchor = "#include <color_fragment>";

  if (
    !shader.vertexShader.includes(vertCommonAnchor) ||
    !shader.vertexShader.includes(vertBeginAnchor) ||
    !shader.fragmentShader.includes(fragCommonAnchor) ||
    !shader.fragmentShader.includes(fragColorAnchor)
  ) {
    throw new Error("Unexpected MeshBasicMaterial shader anchors for instanced particles");
  }

  shader.vertexShader = shader.vertexShader
    .replace(
      vertCommonAnchor,
      `${vertCommonAnchor}\nattribute float aOpacity;\nvarying float vInstanceOpacity;`
    )
    .replace(
      vertBeginAnchor,
      `${vertBeginAnchor}\nvInstanceOpacity = aOpacity;`
    );

  shader.fragmentShader = shader.fragmentShader
    .replace(
      fragCommonAnchor,
      `${fragCommonAnchor}\nvarying float vInstanceOpacity;`
    )
    .replace(
      fragColorAnchor,
      `${fragColorAnchor}\ndiffuseColor.a *= vInstanceOpacity;`
    );
}

function extractSubGeometryByGroups(
  src: THREE.BufferGeometry,
  groups: readonly { start: number; count: number }[]
): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  const attrNames = Object.keys(src.attributes);

  if (src.index) {
    const srcIndex = src.index.array;
    let totalIndices = 0;
    for (const g of groups) {
      totalIndices += g.count;
    }

    const remap = new Map<number, number>();
    const keptVertices: number[] = [];
    const newIndices = new Array<number>(totalIndices);
    let write = 0;

    for (const g of groups) {
      const end = g.start + g.count;
      for (let i = g.start; i < end; i++) {
        const origV = srcIndex[i];
        let mappedV = remap.get(origV);
        if (mappedV === undefined) {
          mappedV = keptVertices.length;
          remap.set(origV, mappedV);
          keptVertices.push(origV);
        }
        newIndices[write++] = mappedV;
      }
    }

    const vertCount = keptVertices.length;
    for (const name of attrNames) {
      const attr = src.attributes[name] as THREE.BufferAttribute;
      const itemSize = attr.itemSize;
      const srcArr = attr.array;
      const ArrayCtor = srcArr.constructor as new (len: number) => THREE.TypedArray;
      const dstArr = new ArrayCtor(vertCount * itemSize);
      for (let i = 0; i < vertCount; i++) {
        const srcOffset = keptVertices[i] * itemSize;
        const dstOffset = i * itemSize;
        for (let c = 0; c < itemSize; c++) {
          dstArr[dstOffset + c] = srcArr[srcOffset + c];
        }
      }
      out.setAttribute(name, new THREE.BufferAttribute(dstArr, itemSize, attr.normalized));
    }
    out.setIndex(newIndices);
  } else {
    let totalVerts = 0;
    for (const g of groups) {
      totalVerts += g.count;
    }
    for (const name of attrNames) {
      const attr = src.attributes[name] as THREE.BufferAttribute;
      const itemSize = attr.itemSize;
      const srcArr = attr.array;
      const ArrayCtor = srcArr.constructor as new (len: number) => THREE.TypedArray;
      const dstArr = new ArrayCtor(totalVerts * itemSize);
      let write = 0;
      for (const g of groups) {
        const start = g.start * itemSize;
        const len = g.count * itemSize;
        for (let i = 0; i < len; i++) {
          dstArr[write + i] = srcArr[start + i];
        }
        write += len;
      }
      out.setAttribute(name, new THREE.BufferAttribute(dstArr, itemSize, attr.normalized));
    }
  }

  return out;
}

interface StaticMergeBucket {
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  geometries: THREE.BufferGeometry[];
}

class StaticBucketCollector {
  private readonly buckets = new Map<THREE.Material, Map<number, StaticMergeBucket>>();

  private getBucket(
    material: THREE.Material,
    castShadow: boolean,
    receiveShadow: boolean
  ): StaticMergeBucket {
    let byFlags = this.buckets.get(material);
    if (!byFlags) {
      byFlags = new Map<number, StaticMergeBucket>();
      this.buckets.set(material, byFlags);
    }
    const flagKey = (castShadow ? 2 : 0) | (receiveShadow ? 1 : 0);
    let bucket = byFlags.get(flagKey);
    if (!bucket) {
      bucket = { material, castShadow, receiveShadow, geometries: [] };
      byFlags.set(flagKey, bucket);
    }
    return bucket;
  }

  public addObjectTree(
    root: THREE.Object3D,
    sharedGeometries: ReadonlySet<THREE.BufferGeometry>
  ): void {
    root.updateMatrixWorld(true);
    const sourceGeosToDispose = new Set<THREE.BufferGeometry>();

    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const srcGeo = obj.geometry;
      if (!sharedGeometries.has(srcGeo)) {
        sourceGeosToDispose.add(srcGeo);
      }

      if (Array.isArray(obj.material)) {
        const matGroups = new Map<THREE.Material, Array<{ start: number; count: number }>>();
        for (const g of srcGeo.groups) {
          const mat = obj.material[g.materialIndex ?? 0];
          if (!mat) continue;
          let list = matGroups.get(mat);
          if (!list) {
            list = [];
            matGroups.set(mat, list);
          }
          list.push(g);
        }
        for (const [mat, groups] of matGroups) {
          const subGeo = extractSubGeometryByGroups(srcGeo, groups);
          subGeo.applyMatrix4(obj.matrixWorld);
          this.getBucket(mat, obj.castShadow, obj.receiveShadow).geometries.push(subGeo);
        }
      } else {
        const baked = srcGeo.clone();
        baked.clearGroups();
        baked.applyMatrix4(obj.matrixWorld);
        this.getBucket(obj.material, obj.castShadow, obj.receiveShadow).geometries.push(baked);
      }
    });

    for (const geo of sourceGeosToDispose) {
      geo.dispose();
    }
  }

  public flushToGroup(target: THREE.Group): void {
    for (const byFlags of this.buckets.values()) {
      for (const bucket of byFlags.values()) {
        const geos = bucket.geometries;
        if (geos.length === 0) continue;

        let mergedGeo: THREE.BufferGeometry;
        if (geos.length === 1) {
          mergedGeo = geos[0];
          mergedGeo.clearGroups();
        } else {
          let hasIndexed = false;
          let hasNonIndexed = false;
          for (const g of geos) {
            if (g.index !== null) {
              hasIndexed = true;
            } else {
              hasNonIndexed = true;
            }
          }
          if (hasIndexed && hasNonIndexed) {
            for (let i = 0; i < geos.length; i++) {
              const g = geos[i];
              if (g.index !== null) {
                const nonIndexed = g.toNonIndexed();
                g.dispose();
                geos[i] = nonIndexed;
              }
            }
          }
          for (const g of geos) {
            g.clearGroups();
          }

          const merged = mergeGeometries(geos, false);
          for (const g of geos) {
            g.dispose();
          }
          if (!merged) {
            throw new Error("Failed to merge static stage geometry bucket");
          }
          mergedGeo = merged;
        }

        const mesh = new THREE.Mesh(mergedGeo, bucket.material);
        mesh.castShadow = bucket.castShadow;
        mesh.receiveShadow = bucket.receiveShadow;
        target.add(mesh);
        freezeStaticLeaf(mesh);
      }
    }
    this.buckets.clear();
  }
}

interface MovingPlatformEntry {
  index: number;
  group: THREE.Group;
}

interface Particle {
  x: number;
  y: number;
  z: number;
  rx: number;
  ry: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  scale: number;
  gravity: number;
  color: THREE.Color;
}

interface ShardData {
  id: string;
  x: number;
  baseY: number;
  z: number;
  phase: number;
}

interface JumpPadVisual {
  pulseRing: THREE.Mesh;
  pulseMat: THREE.MeshBasicMaterial;
  baseY: number;
  phase: number;
}

interface CheckpointVisual {
  id: string;
  crystal: THREE.Mesh;
  crystalMat: THREE.MeshStandardMaterial;
  beacon: THREE.Mesh;
  beaconMat: THREE.MeshBasicMaterial;
  baseY: number;
  active: boolean;
}

interface CloudCluster {
  startIndex: number;
  puffCount: number;
  x: number;
  speed: number;
  minX: number;
  maxX: number;
}

function makeGrassTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;

  const tile = 32;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const even = (x + y) % 2 === 0;
      ctx.fillStyle = even ? "#4ade80" : "#37c86f";
      ctx.fillRect(x * tile, y * tile, tile, tile);
    }
  }

  // Sunlit grass blade speckles
  for (let i = 0; i < 420; i++) {
    const px = (i * 73) % 256;
    const py = (i * 137) % 256;
    ctx.fillStyle = i % 3 === 0 ? "rgba(187, 247, 208, 0.45)" : "rgba(21, 128, 61, 0.25)";
    ctx.fillRect(px, py, 3, 6);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  tex.anisotropy = 4;
  return tex;
}

function makeStoneTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#dfd2bc";
  ctx.fillRect(0, 0, 256, 256);

  const rowH = 32;
  for (let row = 0; row < 8; row++) {
    const offset = (row % 2) * 32;
    for (let col = -1; col < 5; col++) {
      const bx = col * 64 + offset;
      const by = row * rowH;
      const tone = (row * 3 + col * 5) % 3;
      ctx.fillStyle = tone === 0 ? "#e8dcc8" : tone === 1 ? "#d8c7ab" : "#ccb696";
      ctx.fillRect(bx + 2, by + 2, 60, rowH - 4);
      ctx.fillStyle = "rgba(255, 251, 235, 0.35)";
      ctx.fillRect(bx + 2, by + 2, 60, 4);
      ctx.fillStyle = "rgba(120, 96, 68, 0.28)";
      ctx.fillRect(bx + 2, by + rowH - 5, 60, 3);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 1.5);
  tex.anisotropy = 4;
  return tex;
}

function makeMovingDeckTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;

  ctx.fillStyle = "#c0844c";
  ctx.fillRect(0, 0, 256, 256);

  // Warm timber planks
  for (let i = 0; i < 8; i++) {
    ctx.fillStyle = i % 2 === 0 ? "#cc9258" : "#b87c42";
    ctx.fillRect(0, i * 32, 256, 30);
    ctx.fillStyle = "rgba(71, 42, 18, 0.35)";
    ctx.fillRect(0, i * 32 + 30, 256, 2);
  }

  // Cyan brass border and center chevron motif
  ctx.strokeStyle = "#22d3ee";
  ctx.lineWidth = 10;
  ctx.strokeRect(12, 12, 232, 232);

  ctx.fillStyle = "rgba(34, 211, 238, 0.85)";
  ctx.beginPath();
  ctx.moveTo(128, 66);
  ctx.lineTo(176, 126);
  ctx.lineTo(154, 126);
  ctx.lineTo(128, 94);
  ctx.lineTo(102, 126);
  ctx.lineTo(80, 126);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(128, 128);
  ctx.lineTo(176, 188);
  ctx.lineTo(154, 188);
  ctx.lineTo(128, 156);
  ctx.lineTo(102, 188);
  ctx.lineTo(80, 188);
  ctx.closePath();
  ctx.fill();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function makeShadowBlobTexture(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext("2d")!;
  const grad = ctx.createRadialGradient(64, 64, 8, 64, 64, 60);
  grad.addColorStop(0, "rgba(15, 23, 42, 0.52)");
  grad.addColorStop(0.55, "rgba(15, 23, 42, 0.24)");
  grad.addColorStop(1, "rgba(15, 23, 42, 0.0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(canvas);
}

export class SkyhopScene {
  private readonly renderTier: RenderTierSettings;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly sunLight: THREE.DirectionalLight;
  private readonly skyDome: THREE.Mesh;

  private readonly grassTex: THREE.CanvasTexture;
  private readonly stoneTex: THREE.CanvasTexture;
  private readonly movingTex: THREE.CanvasTexture;
  private readonly shadowBlobTex: THREE.CanvasTexture;

  private readonly grassMat: THREE.MeshStandardMaterial;
  private readonly grassSideMat: THREE.MeshStandardMaterial;
  private readonly stoneTopMat: THREE.MeshStandardMaterial;
  private readonly stoneBodyMat: THREE.MeshStandardMaterial;
  private readonly underRockMat: THREE.MeshStandardMaterial;
  private readonly movingDeckMat: THREE.MeshStandardMaterial;
  private readonly trunkMat: THREE.MeshStandardMaterial;
  private readonly leafMatA: THREE.MeshStandardMaterial;
  private readonly leafMatB: THREE.MeshStandardMaterial;
  private readonly goldMat: THREE.MeshStandardMaterial;
  private readonly thrusterMat: THREE.MeshStandardMaterial;
  private readonly crystalMat: THREE.MeshStandardMaterial;
  private readonly haloMat: THREE.MeshBasicMaterial;
  private readonly jumpPadBaseMat: THREE.MeshStandardMaterial;
  private readonly jumpPadRingMat: THREE.MeshStandardMaterial;
  private readonly portalRingMat: THREE.MeshStandardMaterial;
  private readonly vortexMat: THREE.MeshBasicMaterial;

  private readonly thrusterGeo: THREE.ConeGeometry;
  private readonly crystalGeo: THREE.OctahedronGeometry;
  private readonly haloGeo: THREE.TorusGeometry;

  private readonly sharedStageMaterials: ReadonlySet<THREE.Material>;
  private readonly sharedStageGeometries: ReadonlySet<THREE.BufferGeometry>;

  private readonly stageGroup = new THREE.Group();
  private readonly cloudMesh: THREE.InstancedMesh;
  private readonly clouds: CloudCluster[] = [];
  private readonly cloudPuffLocalX = new Float32Array(CLOUD_PUFF_COUNT);

  private movingPlatforms: MovingPlatformEntry[] = [];
  private shards: ShardData[] = [];
  private shardCrystalMesh: THREE.InstancedMesh | null = null;
  private shardHaloMesh: THREE.InstancedMesh | null = null;
  private shardSortIndices = new Int32Array(16);
  private shardSortYs = new Float32Array(16);
  private shardSortDepths = new Float32Array(16);

  private jumpPads: JumpPadVisual[] = [];
  private checkpoints: CheckpointVisual[] = [];
  private portalVortex: THREE.Mesh | null = null;
  private portalRing: THREE.Mesh | null = null;

  private readonly playerRoot = new THREE.Group();
  private readonly playerVisual = new THREE.Group();
  private readonly leftLegPivot = new THREE.Group();
  private readonly rightLegPivot = new THREE.Group();
  private readonly leftArmPivot = new THREE.Group();
  private readonly rightArmPivot = new THREE.Group();
  private readonly scarfTail: THREE.Mesh;
  private readonly shadowBlob: THREE.Mesh;

  private readonly particles: Particle[] = [];
  private readonly particleMesh: THREE.InstancedMesh;
  private readonly particleOpacities = new Float32Array(PARTICLE_POOL_SIZE);
  private readonly particleOpacityAttr: THREE.InstancedBufferAttribute;
  private readonly particleSortIndices = new Int32Array(PARTICLE_POOL_SIZE);
  private readonly particleSortDepths = new Float32Array(PARTICLE_POOL_SIZE);
  private particleCursor = 0;

  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, "XYZ");
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpMatrix = new THREE.Matrix4();
  private readonly tmpColor = new THREE.Color();
  private readonly desiredCam = new THREE.Vector3();
  private readonly desiredLook = new THREE.Vector3();

  private builtStageId = "";
  private camPos = new THREE.Vector3(0, 8, 14);
  private camTarget = new THREE.Vector3(0, 1.5, -4);
  private doubleJumpSpin = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private lastPixelRatio = 0;
  private disposed = false;

  constructor(
    canvas: HTMLCanvasElement,
    config: GameConfig,
    renderTier: RenderTierSettings = detectMobileTier()
  ) {
    this.renderTier = renderTier;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: this.renderTier.antialias,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false
    });
    const initialWidth = Math.max(1, window.innerWidth);
    const initialHeight = Math.max(1, window.innerHeight);
    const initialDpr = resolvePixelRatio(
      window.devicePixelRatio,
      this.renderTier.maxPixelRatio
    );
    this.lastWidth = initialWidth;
    this.lastHeight = initialHeight;
    this.lastPixelRatio = initialDpr;

    this.renderer.setPixelRatio(initialDpr);
    this.renderer.setSize(initialWidth, initialHeight, false);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = this.renderTier.shadowMapType;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(new THREE.Color(config.sky.fog), 0.0085);

    const initialAspect = initialWidth / initialHeight;
    this.camera = new THREE.PerspectiveCamera(
      resolveCameraFov(BASE_CAMERA_FOV, initialAspect),
      initialAspect,
      0.1,
      360
    );

    // Sky dome with warm cyan-gold gradient and sun glow
    this.skyDome = this.createSkyDome(config);
    this.scene.add(this.skyDome);

    // Lighting: warm directional sunlight + sky/ground hemisphere + subtle rim light
    const hemi = new THREE.HemisphereLight(0xdbeafe, 0xf2d0a4, 0.92);
    this.scene.add(hemi);

    this.sunLight = new THREE.DirectionalLight(0xfff4d6, 1.85);
    this.sunLight.position.set(18, 32, 16);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(
      this.renderTier.shadowMapSize,
      this.renderTier.shadowMapSize
    );
    this.sunLight.shadow.camera.near = 2;
    this.sunLight.shadow.camera.far = 96;
    const frustum = 26;
    this.sunLight.shadow.camera.left = -frustum;
    this.sunLight.shadow.camera.right = frustum;
    this.sunLight.shadow.camera.top = frustum;
    this.sunLight.shadow.camera.bottom = -frustum;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    const rimLight = new THREE.DirectionalLight(0x7dd3fc, 0.55);
    rimLight.position.set(-20, 14, -22);
    this.scene.add(rimLight);

    // Shared procedural PBR textures, materials, and reusable stage geometries
    this.grassTex = makeGrassTexture();
    this.stoneTex = makeStoneTexture();
    this.movingTex = makeMovingDeckTexture();

    this.grassMat = new THREE.MeshStandardMaterial({
      map: this.grassTex,
      roughness: 0.78,
      metalness: 0.02
    });
    this.grassSideMat = new THREE.MeshStandardMaterial({
      color: 0x22c55e,
      roughness: 0.82,
      metalness: 0.02
    });
    this.stoneTopMat = new THREE.MeshStandardMaterial({
      map: this.stoneTex,
      color: 0xf7efe0,
      roughness: 0.82,
      metalness: 0.04
    });
    this.stoneBodyMat = new THREE.MeshStandardMaterial({
      map: this.stoneTex,
      color: 0xd9c7ad,
      roughness: 0.88,
      metalness: 0.02
    });
    this.underRockMat = new THREE.MeshStandardMaterial({
      color: 0xba9e80,
      roughness: 0.9,
      metalness: 0.02,
      flatShading: true
    });
    this.movingDeckMat = new THREE.MeshStandardMaterial({
      map: this.movingTex,
      roughness: 0.55,
      metalness: 0.16
    });
    this.trunkMat = new THREE.MeshStandardMaterial({
      color: 0x854d0e,
      roughness: 0.9
    });
    this.leafMatA = new THREE.MeshStandardMaterial({
      color: 0x15803d,
      roughness: 0.78,
      flatShading: true
    });
    this.leafMatB = new THREE.MeshStandardMaterial({
      color: 0x16a34a,
      roughness: 0.75,
      flatShading: true
    });
    this.goldMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      roughness: 0.38,
      metalness: 0.35
    });
    this.thrusterMat = new THREE.MeshStandardMaterial({
      color: 0x22d3ee,
      emissive: 0x06b6d4,
      emissiveIntensity: 0.9,
      roughness: 0.2
    });
    this.crystalMat = new THREE.MeshStandardMaterial({
      color: 0xfbbf24,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.65,
      roughness: 0.18,
      metalness: 0.32
    });
    this.haloMat = new THREE.MeshBasicMaterial({
      color: 0xfef08a,
      transparent: true,
      opacity: 0.72
    });
    this.jumpPadBaseMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      roughness: 0.45,
      metalness: 0.45
    });
    this.jumpPadRingMat = new THREE.MeshStandardMaterial({
      color: 0x22d3ee,
      emissive: 0x06b6d4,
      emissiveIntensity: 1.15,
      roughness: 0.2
    });
    this.portalRingMat = new THREE.MeshStandardMaterial({
      color: 0xfde047,
      emissive: 0xf59e0b,
      emissiveIntensity: 1.25,
      roughness: 0.2,
      metalness: 0.4
    });
    this.vortexMat = new THREE.MeshBasicMaterial({
      color: 0x38bdf8,
      transparent: true,
      opacity: 0.55,
      side: THREE.DoubleSide
    });

    this.thrusterGeo = new THREE.ConeGeometry(0.7, 0.9, 6);
    this.crystalGeo = new THREE.OctahedronGeometry(0.42, 0);
    this.haloGeo = new THREE.TorusGeometry(0.62, 0.04, 8, 24);

    this.sharedStageMaterials = new Set<THREE.Material>([
      this.grassMat,
      this.grassSideMat,
      this.stoneTopMat,
      this.stoneBodyMat,
      this.underRockMat,
      this.movingDeckMat,
      this.trunkMat,
      this.leafMatA,
      this.leafMatB,
      this.goldMat,
      this.thrusterMat,
      this.crystalMat,
      this.haloMat,
      this.jumpPadBaseMat,
      this.jumpPadRingMat,
      this.portalRingMat,
      this.vortexMat
    ]);
    this.sharedStageGeometries = new Set<THREE.BufferGeometry>([
      this.thrusterGeo,
      this.crystalGeo,
      this.haloGeo
    ]);

    this.scene.add(this.stageGroup);
    this.cloudMesh = this.buildClouds();
    this.scene.add(this.cloudMesh);

    // Articulated geometric runner character + contact shadow blob
    this.scarfTail = this.buildPlayerCharacter();
    this.scene.add(this.playerRoot);

    this.shadowBlobTex = makeShadowBlobTexture();
    const blobGeo = new THREE.PlaneGeometry(1.35, 1.35);
    const blobMat = new THREE.MeshBasicMaterial({
      map: this.shadowBlobTex,
      transparent: true,
      depthWrite: false,
      opacity: 0.85
    });
    this.shadowBlob = new THREE.Mesh(blobGeo, blobMat);
    this.shadowBlob.rotation.x = -Math.PI / 2;
    this.scene.add(this.shadowBlob);

    const { mesh: particleMesh, opacityAttr } = this.initParticlePool();
    this.particleMesh = particleMesh;
    this.particleOpacityAttr = opacityAttr;
    this.scene.add(this.particleMesh);

    // Freeze scene & stageGroup local matrices (keeping matrixWorldAutoUpdate = true)
    // to stop the full-scene force=true updateMatrixWorld cascade every frame.
    freezeStaticObject(this.stageGroup);
    freezeStaticObject(this.scene);
    this.scene.updateMatrixWorld(true);

    // Freeze guaranteed static leaves so matrixWorldAutoUpdate = false skips them completely.
    freezeStaticLeaf(hemi);
    freezeStaticLeaf(rimLight);
    freezeStaticLeaf(this.cloudMesh);
    freezeStaticLeaf(this.particleMesh);

    // Precompile the instanced particle shader once during boot (eliminates first-jump hitch).
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camTarget);
    this.camera.updateMatrixWorld();
    this.renderer.compile(this.scene, this.camera);
    this.particleMesh.count = 0;
    this.particleMesh.visible = false;
  }

  public getRenderTier(): RenderTierSettings {
    return this.renderTier;
  }

  public getRendererInfo(): string {
    if (this.disposed) return "WebGL";
    const gl = this.renderer.getContext();
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    if (ext) {
      const unmasked = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (typeof unmasked === "string" && unmasked.length > 0) {
        return unmasked;
      }
    }
    return String(gl.getParameter(gl.RENDERER) || "WebGL");
  }

  public resize(width: number, height: number, force = false): void {
    if (this.disposed) return;
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const dpr = resolvePixelRatio(
      window.devicePixelRatio,
      this.renderTier.maxPixelRatio
    );
    if (
      !force &&
      w === this.lastWidth &&
      h === this.lastHeight &&
      dpr === this.lastPixelRatio
    ) {
      return;
    }
    this.lastWidth = w;
    this.lastHeight = h;
    this.lastPixelRatio = dpr;

    const aspect = w / h;
    this.camera.aspect = aspect;
    this.camera.fov = resolveCameraFov(BASE_CAMERA_FOV, aspect);
    this.camera.updateProjectionMatrix();
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    disposeThreeResources(this.scene, this.renderer, {
      extraGeometries: [...this.sharedStageGeometries],
      extraMaterials: [...this.sharedStageMaterials],
      extraTextures: [
        this.grassTex,
        this.stoneTex,
        this.movingTex,
        this.shadowBlobTex
      ]
    });

    this.movingPlatforms = [];
    this.shards = [];
    this.shardCrystalMesh = null;
    this.shardHaloMesh = null;
    this.jumpPads = [];
    this.checkpoints = [];
    this.clouds.length = 0;
    this.particles.length = 0;
    this.portalVortex = null;
    this.portalRing = null;
    this.builtStageId = "";
  }

  private createSkyDome(config: GameConfig): THREE.Mesh {
    const geo = new THREE.SphereGeometry(220, 32, 24);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        uTop: { value: new THREE.Color(config.sky.top) },
        uHorizon: { value: new THREE.Color(config.sky.horizon) },
        uGlow: { value: new THREE.Color(config.sky.glow) },
        uSunDir: { value: new THREE.Vector3(0.45, 0.34, -0.82).normalize() }
      },
      vertexShader: `
        varying vec3 vWorldDir;
        void main() {
          vWorldDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 uTop;
        uniform vec3 uHorizon;
        uniform vec3 uGlow;
        uniform vec3 uSunDir;
        varying vec3 vWorldDir;
        void main() {
          vec3 dir = normalize(vWorldDir);
          float h = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
          vec3 col = mix(uHorizon, uTop, pow(clamp(dir.y, 0.0, 1.0), 0.62));
          float horizonBand = exp(-abs(dir.y + 0.04) * 5.8);
          col = mix(col, uGlow, horizonBand * 0.62);
          float lowerFade = 1.0 - smoothstep(-0.45, -0.02, dir.y);
          col = mix(col, uHorizon * 0.92, lowerFade * 0.5);
          float sunAmt = max(dot(dir, uSunDir), 0.0);
          col += vec3(1.0, 0.94, 0.76) * pow(sunAmt, 36.0) * 0.65;
          col += vec3(1.0, 0.98, 0.9) * smoothstep(0.9965, 0.9992, sunAmt) * 0.9;
          gl_FragColor = vec4(col, 1.0);
        }
      `
    });
    return new THREE.Mesh(geo, mat);
  }

  private buildClouds(): THREE.InstancedMesh {
    const cloudMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.95,
      metalness: 0,
      emissive: 0xfff8e7,
      emissiveIntensity: 0.14
    });
    const puffGeo = new THREE.DodecahedronGeometry(1, 1);
    const mesh = new THREE.InstancedMesh(puffGeo, cloudMat, CLOUD_PUFF_COUNT);
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    const arr = mesh.instanceMatrix.array as Float32Array;
    let puffIndex = 0;

    for (let i = 0; i < CLOUD_CLUSTER_COUNT; i++) {
      const puffs = 3 + (i % 3);
      const side = i % 2 === 0 ? -1 : 1;
      const spreadX = side * (16 + ((i * 11) % 34));
      const y = i < 10 ? -6.5 + (i % 4) * 1.7 : 3 + (i % 6) * 3.1;
      const z = 12 - i * 4.2;

      const startIndex = puffIndex;
      for (let j = 0; j < puffs; j++) {
        const s = 1.4 + ((i + j * 3) % 4) * 0.55;
        const localX = (j - (puffs - 1) * 0.5) * 1.65;
        const localY = (j % 2) * 0.38;
        const localZ = (((j * 7) % 3) - 1) * 0.55;

        this.cloudPuffLocalX[puffIndex] = localX;

        const base = puffIndex * 16;
        arr[base] = s * 1.35;
        arr[base + 1] = 0;
        arr[base + 2] = 0;
        arr[base + 3] = 0;
        arr[base + 4] = 0;
        arr[base + 5] = s * 0.62;
        arr[base + 6] = 0;
        arr[base + 7] = 0;
        arr[base + 8] = 0;
        arr[base + 9] = 0;
        arr[base + 10] = s * 1.0;
        arr[base + 11] = 0;
        arr[base + 12] = spreadX + localX;
        arr[base + 13] = y + localY;
        arr[base + 14] = z + localZ;
        arr[base + 15] = 1;

        puffIndex += 1;
      }

      this.clouds.push({
        startIndex,
        puffCount: puffs,
        x: spreadX,
        speed: 0.35 + (i % 5) * 0.14,
        minX: -58,
        maxX: 58
      });
    }

    mesh.count = puffIndex;
    mesh.instanceMatrix.needsUpdate = true;
    return mesh;
  }

  private buildPlayerCharacter(): THREE.Mesh {
    const tunicMat = new THREE.MeshStandardMaterial({
      color: 0x0284c7,
      roughness: 0.45,
      metalness: 0.08
    });
    const trimMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      roughness: 0.4,
      metalness: 0.2,
      emissive: 0xb45309,
      emissiveIntensity: 0.15
    });
    const skinMat = new THREE.MeshStandardMaterial({
      color: 0xfde0c1,
      roughness: 0.6
    });
    const bootMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.65
    });
    const capMat = new THREE.MeshStandardMaterial({
      color: 0xf97316,
      roughness: 0.48
    });
    const visorMat = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.2,
      metalness: 0.4
    });

    // Legs (pivoted at hips y = 0.54)
    this.leftLegPivot.position.set(-0.15, 0.54, 0);
    this.rightLegPivot.position.set(0.15, 0.54, 0);

    const legGeo = new THREE.BoxGeometry(0.18, 0.46, 0.22);
    const bootGeo = new THREE.BoxGeometry(0.2, 0.14, 0.3);

    const leftLeg = new THREE.Mesh(legGeo, bootMat);
    leftLeg.position.set(0, -0.24, 0);
    leftLeg.castShadow = true;
    freezeStaticObject(leftLeg);
    const leftBoot = new THREE.Mesh(bootGeo, trimMat);
    leftBoot.position.set(0, -0.47, 0.04);
    leftBoot.castShadow = true;
    freezeStaticObject(leftBoot);
    this.leftLegPivot.add(leftLeg, leftBoot);

    const rightLeg = new THREE.Mesh(legGeo, bootMat);
    rightLeg.position.set(0, -0.24, 0);
    rightLeg.castShadow = true;
    freezeStaticObject(rightLeg);
    const rightBoot = new THREE.Mesh(bootGeo, trimMat);
    rightBoot.position.set(0, -0.47, 0.04);
    rightBoot.castShadow = true;
    freezeStaticObject(rightBoot);
    this.rightLegPivot.add(rightLeg, rightBoot);

    // Torso
    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.56, 0.34), tunicMat);
    torso.position.set(0, 0.82, 0);
    torso.castShadow = true;
    torso.receiveShadow = true;
    freezeStaticObject(torso);

    // Merge rigid belt + backpack (same trimMat, same castShadow/receiveShadow)
    const beltGeo = new THREE.BoxGeometry(0.58, 0.1, 0.38);
    beltGeo.translate(0, 0.62, 0);
    const packGeo = new THREE.BoxGeometry(0.34, 0.38, 0.18);
    packGeo.translate(0, 0.86, -0.22);
    const beltPackGeo = mergeGeometries([beltGeo, packGeo], false);
    beltGeo.dispose();
    packGeo.dispose();
    if (!beltPackGeo) {
      throw new Error("Failed to merge player belt and pack geometries");
    }
    const beltAndPack = new THREE.Mesh(beltPackGeo, trimMat);
    beltAndPack.castShadow = true;
    freezeStaticObject(beltAndPack);

    const scarfCollar = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.27, 0.12, 10), capMat);
    scarfCollar.position.set(0, 1.11, 0);
    freezeStaticObject(scarfCollar);

    const scarfTail = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.07, 0.38), capMat);
    scarfTail.position.set(0, 1.07, -0.26);
    scarfTail.castShadow = true;

    // Arms (pivoted at shoulders y = 1.04)
    this.leftArmPivot.position.set(-0.36, 1.04, 0);
    this.rightArmPivot.position.set(0.36, 1.04, 0);
    const armGeo = new THREE.BoxGeometry(0.16, 0.44, 0.18);
    const handGeo = new THREE.SphereGeometry(0.09, 10, 8);

    const leftArm = new THREE.Mesh(armGeo, tunicMat);
    leftArm.position.set(0, -0.2, 0);
    leftArm.castShadow = true;
    freezeStaticObject(leftArm);
    const leftHand = new THREE.Mesh(handGeo, skinMat);
    leftHand.position.set(0, -0.44, 0);
    freezeStaticObject(leftHand);
    this.leftArmPivot.add(leftArm, leftHand);

    const rightArm = new THREE.Mesh(armGeo, tunicMat);
    rightArm.position.set(0, -0.2, 0);
    rightArm.castShadow = true;
    freezeStaticObject(rightArm);
    const rightHand = new THREE.Mesh(handGeo, skinMat);
    rightHand.position.set(0, -0.44, 0);
    freezeStaticObject(rightHand);
    this.rightArmPivot.add(rightArm, rightHand);

    // Head + merged explorer cap (capTop + capBrim) + visor eyes (+Z is forward)
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.44, 0.42, 0.42), skinMat);
    head.position.set(0, 1.36, 0);
    head.castShadow = true;
    freezeStaticObject(head);

    const capTopGeo = new THREE.BoxGeometry(0.48, 0.16, 0.48);
    capTopGeo.translate(0, 1.56, 0);
    const capBrimGeo = new THREE.BoxGeometry(0.44, 0.06, 0.22);
    capBrimGeo.translate(0, 1.49, 0.24);
    const capGeo = mergeGeometries([capTopGeo, capBrimGeo], false);
    capTopGeo.dispose();
    capBrimGeo.dispose();
    if (!capGeo) {
      throw new Error("Failed to merge player cap geometries");
    }
    const cap = new THREE.Mesh(capGeo, capMat);
    cap.castShadow = true;
    freezeStaticObject(cap);

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.13, 0.08), visorMat);
    visor.position.set(0, 1.38, 0.2);
    freezeStaticObject(visor);

    this.playerVisual.add(
      this.leftLegPivot,
      this.rightLegPivot,
      torso,
      beltAndPack,
      scarfCollar,
      scarfTail,
      this.leftArmPivot,
      this.rightArmPivot,
      head,
      cap,
      visor
    );

    this.playerRoot.add(this.playerVisual);
    return scarfTail;
  }

  private initParticlePool(): {
    mesh: THREE.InstancedMesh;
    opacityAttr: THREE.InstancedBufferAttribute;
  } {
    const geo = new THREE.OctahedronGeometry(0.16, 0);
    const opacityAttr = new THREE.InstancedBufferAttribute(this.particleOpacities, 1);
    opacityAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute("aOpacity", opacityAttr);

    const particleMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 1
    });
    particleMat.customProgramCacheKey = () => "skyhop-instanced-particle-opacity-v1";
    particleMat.onBeforeCompile = (shader) => {
      patchInstancedParticleShader(shader);
    };

    const mesh = new THREE.InstancedMesh(geo, particleMat, PARTICLE_POOL_SIZE);
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    // Initialize slot 0 so instanceColor exists and shader precompilation runs with USE_INSTANCING_COLOR
    this.tmpMatrix.identity();
    mesh.setMatrixAt(0, this.tmpMatrix);
    mesh.setColorAt(0, this.tmpColor.setHex(0xffffff));
    if (mesh.instanceColor) {
      mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    }
    this.particleOpacities[0] = 1;
    mesh.count = 1;
    mesh.visible = true;

    for (let i = 0; i < PARTICLE_POOL_SIZE; i++) {
      this.particles.push({
        x: 0,
        y: 0,
        z: 0,
        rx: 0,
        ry: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        life: 0,
        maxLife: 0.5,
        scale: 1,
        gravity: 9,
        color: new THREE.Color(0xffffff)
      });
    }

    return { mesh, opacityAttr };
  }

  private spawnParticles(
    x: number,
    y: number,
    z: number,
    colorHex: number,
    count: number,
    speed: number,
    upBoost: number,
    scale: number,
    life: number,
    gravity = 10
  ): void {
    for (let i = 0; i < count; i++) {
      const p = this.particles[this.particleCursor];
      this.particleCursor = (this.particleCursor + 1) % this.particles.length;

      const angle = (Math.PI * 2 * i) / count + Math.random() * 0.5;
      const mag = speed * (0.45 + Math.random() * 0.75);
      p.x = x + (Math.random() - 0.5) * 0.35;
      p.y = y + Math.random() * 0.25;
      p.z = z + (Math.random() - 0.5) * 0.35;
      p.vx = Math.cos(angle) * mag;
      p.vy = upBoost + Math.random() * speed * 0.8;
      p.vz = Math.sin(angle) * mag;
      p.life = life * (0.75 + Math.random() * 0.4);
      p.maxLife = p.life;
      p.scale = scale * (0.7 + Math.random() * 0.6);
      p.gravity = gravity;
      p.color.setHex(colorHex);
    }
  }

  public triggerEvents(events: readonly SimEvent[]): void {
    if (this.disposed) return;
    for (const ev of events) {
      switch (ev.type) {
        case "land":
          this.spawnParticles(ev.x, ev.y + 0.08, ev.z, 0xf3e8d2, 9, 3.2, 1.4, 0.85, 0.42, 7);
          break;
        case "jump":
          this.spawnParticles(ev.x, ev.y + 0.08, ev.z, 0xe0f2fe, 7, 2.5, 0.8, 0.7, 0.35, 3);
          break;
        case "double_jump":
          this.doubleJumpSpin = Math.PI * 2;
          this.spawnParticles(ev.x, ev.y + 0.15, ev.z, 0x38bdf8, 12, 4.4, 1.1, 0.9, 0.48, 2);
          break;
        case "shard":
          this.spawnParticles(ev.x, ev.y, ev.z, 0xfbbf24, 14, 4.8, 3.5, 1.0, 0.65, 9);
          break;
        case "jump_pad":
          this.spawnParticles(ev.x, ev.y + 0.2, ev.z, 0x22d3ee, 16, 5.2, 5.8, 1.05, 0.62, 6);
          break;
        case "checkpoint":
          this.spawnParticles(ev.x, ev.y + 1.2, ev.z, 0x34d399, 16, 4.2, 4.8, 1.1, 0.75, 5);
          break;
        case "respawn":
          this.spawnParticles(ev.x, ev.y + 0.6, ev.z, 0xbae6fd, 12, 3.6, 2.8, 0.9, 0.52, 4);
          break;
        case "stage_clear":
        case "victory":
          this.spawnParticles(ev.x, ev.y, ev.z, 0xfde047, 24, 6.2, 6.2, 1.25, 0.95, 7);
          break;
      }
    }
  }

  private clearStageGroup(): void {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const instancedMeshes = new Set<THREE.InstancedMesh>();

    this.stageGroup.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      if (obj instanceof THREE.InstancedMesh) {
        instancedMeshes.add(obj);
      }
      if (!this.sharedStageGeometries.has(obj.geometry)) {
        geometries.add(obj.geometry);
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!this.sharedStageMaterials.has(mat)) materials.add(mat);
      }
    });

    for (const inst of instancedMeshes) {
      inst.dispose();
    }
    for (const geo of geometries) {
      geo.dispose();
    }
    for (const mat of materials) {
      mat.dispose();
    }

    while (this.stageGroup.children.length > 0) {
      const child = this.stageGroup.children[0];
      this.stageGroup.remove(child);
    }

    this.movingPlatforms = [];
    this.shards = [];
    this.shardCrystalMesh = null;
    this.shardHaloMesh = null;
    this.jumpPads = [];
    this.checkpoints = [];
    this.portalVortex = null;
    this.portalRing = null;
  }

  private createPineTree(): THREE.Group {
    const tree = new THREE.Group();

    const trunk = new THREE.Mesh(
      new THREE.CylinderGeometry(0.12, 0.18, 0.75, 7),
      this.trunkMat
    );
    trunk.position.y = 0.37;
    trunk.castShadow = true;

    const tier1 = new THREE.Mesh(new THREE.ConeGeometry(0.85, 1.25, 7), this.leafMatA);
    tier1.position.y = 1.15;
    tier1.castShadow = true;

    const tier2 = new THREE.Mesh(new THREE.ConeGeometry(0.66, 1.05, 7), this.leafMatB);
    tier2.position.y = 1.85;
    tier2.castShadow = true;

    const tier3 = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.82, 7), this.leafMatA);
    tier3.position.y = 2.45;
    tier3.castShadow = true;

    tree.add(trunk, tier1, tier2, tier3);
    return tree;
  }

  private createStonePillar(height = 2.3): THREE.Group {
    const group = new THREE.Group();

    const base = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.24, 0.75), this.stoneTopMat);
    base.position.y = 0.12;
    base.castShadow = true;

    const shaft = new THREE.Mesh(
      new THREE.CylinderGeometry(0.24, 0.28, height, 8),
      this.stoneBodyMat
    );
    shaft.position.y = 0.24 + height * 0.5;
    shaft.castShadow = true;

    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.29, 0.29, 0.16, 8),
      this.goldMat
    );
    band.position.y = height - 0.15;

    const cap = new THREE.Mesh(new THREE.BoxGeometry(0.78, 0.22, 0.78), this.stoneTopMat);
    cap.position.y = 0.24 + height + 0.1;
    cap.castShadow = true;

    group.add(base, shaft, band, cap);
    return group;
  }

  private buildPlatformMesh(def: PlatformDef): THREE.Group {
    const group = new THREE.Group();
    const [w, h, d] = def.size;

    const capH = Math.min(0.36, h * 0.34);
    const bodyH = Math.max(0.25, h - capH);

    // Top walkable slab aligns with local y = 0 at top surface
    const capMat: THREE.Material | THREE.Material[] =
      def.style === "grass"
        ? [
            this.grassSideMat,
            this.grassSideMat,
            this.grassMat,
            this.grassSideMat,
            this.grassSideMat,
            this.grassSideMat
          ]
        : def.style === "moving"
          ? this.movingDeckMat
          : this.stoneTopMat;

    const capW = def.style === "moving" ? w : w + 0.24;
    const capD = def.style === "moving" ? d : d + 0.24;
    const cap = new THREE.Mesh(new THREE.BoxGeometry(capW, capH, capD), capMat);
    cap.position.y = -capH * 0.5;
    cap.receiveShadow = true;
    cap.castShadow = true;
    group.add(cap);

    const body = new THREE.Mesh(
      new THREE.BoxGeometry(w * 0.96, bodyH, d * 0.96),
      def.style === "moving" ? this.stoneTopMat : this.stoneBodyMat
    );
    body.position.y = -capH - bodyH * 0.5;
    body.receiveShadow = true;
    body.castShadow = true;
    group.add(body);

    // Sculpted floating island rocky spire underneath
    if (def.style !== "moving") {
      const spireH = Math.min(4.2, Math.max(1.8, (w + d) * 0.26));
      const spireRadius = Math.min(w, d) * 0.46;
      const spire = new THREE.Mesh(
        new THREE.CylinderGeometry(spireRadius, spireRadius * 0.14, spireH, 6),
        this.underRockMat
      );
      spire.position.y = -h - spireH * 0.46;
      spire.rotation.y = Math.PI / 6;
      spire.castShadow = true;
      group.add(spire);

      // Subtle floating pebbles below large islands
      if (w >= 6) {
        const pebbleGeo = new THREE.DodecahedronGeometry(0.34, 0);
        const p1 = new THREE.Mesh(pebbleGeo, this.underRockMat);
        p1.position.set(w * 0.24, -h - spireH * 0.72, d * 0.16);
        const p2 = new THREE.Mesh(pebbleGeo, this.underRockMat);
        p2.scale.setScalar(0.7);
        p2.position.set(-w * 0.26, -h - spireH * 0.85, -d * 0.18);
        group.add(p1, p2);
      }
    } else {
      // Glowing cyan hover thruster crystal under moving platforms
      const thruster = new THREE.Mesh(this.thrusterGeo, this.thrusterMat);
      thruster.rotation.x = Math.PI;
      thruster.position.y = -h - 0.42;
      group.add(thruster);
    }

    // Non-blocking corner scenery
    const ox = w * 0.5 - 0.95;
    const oz = d * 0.5 - 0.95;
    if (def.decor === "trees" && w >= 6.5 && d >= 6) {
      const t1 = this.createPineTree();
      t1.position.set(-ox, 0, -oz);
      t1.scale.setScalar(0.92);
      const t2 = this.createPineTree();
      t2.position.set(ox, 0, oz);
      t2.scale.setScalar(0.76);
      group.add(t1, t2);
    } else if (def.decor === "pillars" && w >= 5.2 && d >= 5.2) {
      const p1 = this.createStonePillar(2.2);
      p1.position.set(-ox, 0, -oz);
      const p2 = this.createStonePillar(2.2);
      p2.position.set(ox, 0, -oz);
      group.add(p1, p2);
    } else if (def.decor === "arch" && w >= 7) {
      const p1 = this.createStonePillar(3.1);
      p1.position.set(-ox, 0, -oz + 0.4);
      const p2 = this.createStonePillar(3.1);
      p2.position.set(ox, 0, -oz + 0.4);
      group.add(p1, p2);
    }

    return group;
  }

  private buildStage(stage: StageDef): void {
    this.clearStageGroup();
    this.builtStageId = stage.id;

    const collector = new StaticBucketCollector();

    // Platforms: merge purely static platforms into shared material/shadow buckets,
    // keep moving platforms (def.motion !== undefined) dynamic with frozen rigid children.
    for (let i = 0; i < stage.platforms.length; i++) {
      const def = stage.platforms[i];
      const group = this.buildPlatformMesh(def);
      group.position.set(def.pos[0], def.pos[1], def.pos[2]);

      if (def.motion === undefined) {
        collector.addObjectTree(group, this.sharedStageGeometries);
      } else {
        configurePlatformMatrixPolicy(group, def);
        for (const child of group.children) {
          freezeStaticObject(child);
        }
        this.stageGroup.add(group);
        this.movingPlatforms.push({ index: i, group });
      }
    }

    // Collectible amber shards -> two InstancedMeshes (crystals + depth-sorted halos)
    const shardCount = stage.shards.length;
    if (shardCount > this.shardSortIndices.length) {
      this.shardSortIndices = new Int32Array(shardCount);
      this.shardSortYs = new Float32Array(shardCount);
      this.shardSortDepths = new Float32Array(shardCount);
    }
    stage.shards.forEach((s, idx) => {
      this.shards.push({
        id: s.id,
        x: s.pos[0],
        baseY: s.pos[1],
        z: s.pos[2],
        phase: idx * 0.85
      });
    });
    if (shardCount > 0) {
      const crystalMesh = new THREE.InstancedMesh(
        this.crystalGeo,
        this.crystalMat,
        shardCount
      );
      crystalMesh.castShadow = true;
      crystalMesh.frustumCulled = false;
      crystalMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.stageGroup.add(crystalMesh);
      freezeStaticLeaf(crystalMesh);
      this.shardCrystalMesh = crystalMesh;

      const haloMesh = new THREE.InstancedMesh(
        this.haloGeo,
        this.haloMat,
        shardCount
      );
      haloMesh.frustumCulled = false;
      haloMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.stageGroup.add(haloMesh);
      freezeStaticLeaf(haloMesh);
      this.shardHaloMesh = haloMesh;
    }

    // Cyan jump pads: merge static base/ring/core, keep pulsing ring dynamic
    stage.jumpPads.forEach((jp, idx) => {
      const baseY = jp.pos[1] + 0.06;
      const staticGroup = new THREE.Group();
      staticGroup.position.set(jp.pos[0], baseY, jp.pos[2]);

      const base = new THREE.Mesh(
        new THREE.CylinderGeometry(jp.radius * 0.88, jp.radius, 0.14, 20),
        this.jumpPadBaseMat
      );
      base.receiveShadow = true;

      const ring = new THREE.Mesh(
        new THREE.TorusGeometry(jp.radius * 0.68, 0.11, 10, 28),
        this.jumpPadRingMat
      );
      ring.rotation.x = Math.PI / 2;
      ring.position.y = 0.11;

      const core = new THREE.Mesh(
        new THREE.CylinderGeometry(jp.radius * 0.45, jp.radius * 0.45, 0.16, 16),
        this.jumpPadRingMat
      );
      core.position.y = 0.04;

      staticGroup.add(base, ring, core);
      collector.addObjectTree(staticGroup, this.sharedStageGeometries);

      const pulseMat = new THREE.MeshBasicMaterial({
        color: 0x67e8f9,
        transparent: true,
        opacity: 0.75
      });
      const pulseRing = new THREE.Mesh(
        new THREE.TorusGeometry(jp.radius * 0.72, 0.05, 8, 24),
        pulseMat
      );
      pulseRing.rotation.x = Math.PI / 2;
      pulseRing.position.set(jp.pos[0], baseY + 0.35, jp.pos[2]);
      this.stageGroup.add(pulseRing);
      this.jumpPads.push({ pulseRing, pulseMat, baseY, phase: idx * 1.4 });
    });

    // Checkpoint obelisks: merge static plinth/obelisk, keep crystal dynamic and beacon hidden until active
    for (const cp of stage.checkpoints) {
      const staticGroup = new THREE.Group();
      staticGroup.position.set(cp.pos[0], cp.pos[1], cp.pos[2]);

      const plinth = new THREE.Mesh(
        new THREE.CylinderGeometry(0.65, 0.82, 0.32, 8),
        this.stoneTopMat
      );
      plinth.position.y = 0.16;
      plinth.castShadow = true;
      plinth.receiveShadow = true;

      const obelisk = new THREE.Mesh(
        new THREE.CylinderGeometry(0.22, 0.44, 1.85, 4),
        this.stoneBodyMat
      );
      obelisk.position.y = 1.24;
      obelisk.rotation.y = Math.PI / 4;
      obelisk.castShadow = true;

      staticGroup.add(plinth, obelisk);
      collector.addObjectTree(staticGroup, this.sharedStageGeometries);

      const crystalMatCp = new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0284c7,
        emissiveIntensity: 0.65,
        roughness: 0.2,
        metalness: 0.25
      });
      const crystal = new THREE.Mesh(new THREE.OctahedronGeometry(0.36, 0), crystalMatCp);
      crystal.position.set(cp.pos[0], cp.pos[1] + 2.58, cp.pos[2]);
      crystal.scale.set(0.85, 1.35, 0.85);
      this.stageGroup.add(crystal);

      const beaconMat = new THREE.MeshBasicMaterial({
        color: 0x34d399,
        transparent: true,
        opacity: 0,
        depthWrite: false
      });
      const beacon = new THREE.Mesh(
        new THREE.CylinderGeometry(0.18, 0.36, 5.2, 12, 1, true),
        beaconMat
      );
      beacon.position.set(cp.pos[0], cp.pos[1] + 2.9, cp.pos[2]);
      beacon.visible = false;
      this.stageGroup.add(beacon);
      freezeStaticLeaf(beacon);

      this.checkpoints.push({
        id: cp.id,
        crystal,
        crystalMat: crystalMatCp,
        beacon,
        beaconMat,
        baseY: cp.pos[1] + 2.58,
        active: false
      });
    }

    // Glowing Stage Goal Portal: merge static stone arch/step/posts, keep ring & vortex animated
    {
      const gx = stage.goal.pos[0];
      const gy = stage.goal.pos[1];
      const gz = stage.goal.pos[2];

      const staticGroup = new THREE.Group();
      staticGroup.position.set(gx, gy, gz);

      const step = new THREE.Mesh(
        new THREE.CylinderGeometry(2.2, 2.5, 0.24, 16),
        this.stoneTopMat
      );
      step.position.y = 0.12;
      step.receiveShadow = true;

      const archOuter = new THREE.Mesh(
        new THREE.TorusGeometry(1.75, 0.26, 12, 32, Math.PI),
        this.stoneTopMat
      );
      archOuter.position.y = 1.7;
      archOuter.castShadow = true;

      const leftPost = new THREE.Mesh(
        new THREE.BoxGeometry(0.54, 1.85, 0.56),
        this.stoneBodyMat
      );
      leftPost.position.set(-1.75, 0.92, 0);
      leftPost.castShadow = true;
      const rightPost = new THREE.Mesh(
        new THREE.BoxGeometry(0.54, 1.85, 0.56),
        this.stoneBodyMat
      );
      rightPost.position.set(1.75, 0.92, 0);
      rightPost.castShadow = true;

      staticGroup.add(step, archOuter, leftPost, rightPost);
      collector.addObjectTree(staticGroup, this.sharedStageGeometries);

      const portalRing = new THREE.Mesh(
        new THREE.TorusGeometry(1.42, 0.12, 12, 32),
        this.portalRingMat
      );
      portalRing.position.set(gx, gy + 1.75, gz);

      const vortex = new THREE.Mesh(new THREE.CircleGeometry(1.34, 28), this.vortexMat);
      vortex.position.set(gx, gy + 1.75, gz);

      this.stageGroup.add(portalRing, vortex);
      this.portalRing = portalRing;
      this.portalVortex = vortex;
    }

    collector.flushToGroup(this.stageGroup);
  }

  public render(state: SimState, dt: number): void {
    if (this.disposed) return;
    const stage = getCurrentStage(state);
    if (stage.id !== this.builtStageId) {
      this.buildStage(stage);
      const p = state.player;
      this.camPos.set(p.x + 2.5, p.y + 7.2, p.z + 11.5);
      this.camTarget.set(p.x, p.y + 1.5, p.z - 5);
    }

    const t = state.elapsed;
    const p = state.player;

    // Update third-person camera first so matrixWorldInverse is exact for depth-sorting halos & particles
    if (state.mode === "title") {
      const swayX = Math.sin(t * 0.42) * 3.8;
      const swayY = Math.cos(t * 0.35) * 0.55;
      this.desiredCam.set(p.x + 2.2 + swayX, p.y + 6.4 + swayY, p.z + 10.6);
      this.desiredLook.set(p.x + 0.6, p.y + 2.0, p.z - 9.0);
    } else {
      const lookAheadX = THREE.MathUtils.clamp(p.vx * 0.24, -2.2, 2.2);
      const lookAheadZ = THREE.MathUtils.clamp(p.vz * 0.2, -2.5, 1.5);
      this.desiredCam.set(p.x + lookAheadX * 0.55, p.y + 6.4, p.z + 10.6);
      this.desiredLook.set(p.x + lookAheadX, p.y + 1.55, p.z - 4.8 + lookAheadZ);
    }

    const followAlpha = 1 - Math.exp(-dt * 6.5);
    this.camPos.lerp(this.desiredCam, followAlpha);
    this.camTarget.lerp(this.desiredLook, followAlpha);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camTarget);
    this.camera.updateMatrixWorld();
    this.camera.matrixWorldInverse.copy(this.camera.matrixWorld).invert();
    this.skyDome.position.copy(this.camPos);

    const camInv = this.camera.matrixWorldInverse.elements;

    // Update dynamic platforms
    for (const entry of this.movingPlatforms) {
      const pose = state.platformPoses[entry.index];
      if (pose) {
        entry.group.position.set(pose.x, pose.topY, pose.z);
      }
    }

    // Update collectible shards: compact uncollected shards into [0..activeCount - 1]
    // with per-frame bob/spin and view-depth-sorted transparent halos.
    if (this.shardCrystalMesh && this.shardHaloMesh) {
      const collectedIds = state.collectedShardIds;
      let activeCount = 0;

      for (let i = 0; i < this.shards.length; i++) {
        const s = this.shards[i];
        if (collectedIds.includes(s.id)) continue;

        const bobY = s.baseY + Math.sin(t * 2.8 + s.phase) * 0.22;

        this.tmpPos.set(s.x, bobY, s.z);
        this.tmpEuler.set(0, t * 2.1 + s.phase, 0, "XYZ");
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.tmpScale.set(0.82, 1.38, 0.82);
        this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        this.shardCrystalMesh.setMatrixAt(activeCount, this.tmpMatrix);

        const viewZ = camInv[2] * s.x + camInv[6] * bobY + camInv[10] * s.z + camInv[14];
        this.shardSortIndices[activeCount] = i;
        this.shardSortYs[activeCount] = bobY;
        this.shardSortDepths[activeCount] = -viewZ;
        activeCount += 1;
      }

      if (activeCount === 0) {
        this.shardCrystalMesh.count = 0;
        this.shardCrystalMesh.visible = false;
        this.shardHaloMesh.count = 0;
        this.shardHaloMesh.visible = false;
      } else {
        for (let i = 1; i < activeCount; i++) {
          const idx = this.shardSortIndices[i];
          const y = this.shardSortYs[i];
          const depth = this.shardSortDepths[i];
          let j = i - 1;
          while (j >= 0 && this.shardSortDepths[j] < depth) {
            this.shardSortIndices[j + 1] = this.shardSortIndices[j];
            this.shardSortYs[j + 1] = this.shardSortYs[j];
            this.shardSortDepths[j + 1] = this.shardSortDepths[j];
            j -= 1;
          }
          this.shardSortIndices[j + 1] = idx;
          this.shardSortYs[j + 1] = y;
          this.shardSortDepths[j + 1] = depth;
        }

        this.tmpScale.set(1, 1, 1);
        for (let slot = 0; slot < activeCount; slot++) {
          const s = this.shards[this.shardSortIndices[slot]];
          const bobY = this.shardSortYs[slot];
          this.tmpPos.set(s.x, bobY, s.z);
          this.tmpEuler.set(Math.PI * 0.42, 0, -t * 1.6 + s.phase, "XYZ");
          this.tmpQuat.setFromEuler(this.tmpEuler);
          this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
          this.shardHaloMesh.setMatrixAt(slot, this.tmpMatrix);
        }

        this.shardCrystalMesh.count = activeCount;
        this.shardCrystalMesh.visible = true;
        this.shardCrystalMesh.instanceMatrix.needsUpdate = true;

        this.shardHaloMesh.count = activeCount;
        this.shardHaloMesh.visible = true;
        this.shardHaloMesh.instanceMatrix.needsUpdate = true;
      }
    }

    // Update jump pad pulse rings
    for (const jp of this.jumpPads) {
      const cycle = (t * 1.45 + jp.phase) % 1;
      jp.pulseRing.position.y = jp.baseY + 0.18 + cycle * 1.15;
      const scale = 0.85 + cycle * 0.48;
      jp.pulseRing.scale.setScalar(scale);
      jp.pulseMat.opacity = (1 - cycle) * 0.85;
    }

    // Update checkpoint obelisks
    for (const cp of this.checkpoints) {
      const active = state.activatedCheckpointIds.includes(cp.id);
      cp.crystal.position.y = cp.baseY + Math.sin(t * 3.0) * 0.14;
      cp.crystal.rotation.y = t * (active ? 3.4 : 1.3);
      if (active !== cp.active) {
        cp.active = active;
        cp.beacon.visible = active;
        if (active) {
          cp.crystalMat.color.setHex(0x34d399);
          cp.crystalMat.emissive.setHex(0x10b981);
          cp.crystalMat.emissiveIntensity = 1.2;
        } else {
          cp.crystalMat.color.setHex(0x38bdf8);
          cp.crystalMat.emissive.setHex(0x0284c7);
          cp.crystalMat.emissiveIntensity = 0.65;
          cp.beaconMat.opacity = 0;
        }
      }
      if (active) {
        cp.beaconMat.opacity = 0.24 + Math.sin(t * 4.5) * 0.08;
      }
    }

    // Animate goal portal
    if (this.portalRing && this.portalVortex) {
      this.portalRing.rotation.z = t * 1.4;
      const pulse = 0.94 + Math.sin(t * 3.6) * 0.07;
      this.portalVortex.scale.setScalar(pulse);
    }

    // Drift instanced cloud puffs gently across the archipelago (X translation only)
    const cloudArray = this.cloudMesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < this.clouds.length; i++) {
      const c = this.clouds[i];
      c.x += c.speed * dt;
      if (c.x > c.maxX) {
        c.x = c.minX;
      }
      const end = c.startIndex + c.puffCount;
      for (let k = c.startIndex; k < end; k++) {
        cloudArray[k * 16 + 12] = c.x + this.cloudPuffLocalX[k];
      }
    }
    this.cloudMesh.instanceMatrix.needsUpdate = true;

    // Update runner character pose and animations
    this.playerRoot.position.set(p.x, p.y, p.z);
    this.playerRoot.rotation.y = p.facingYaw;

    const sy = 1 + p.squash;
    const sxz = 1 / Math.sqrt(Math.max(0.5, sy));
    this.playerVisual.scale.set(sxz, sy, sxz);

    if (this.doubleJumpSpin > 0.01) {
      this.doubleJumpSpin = Math.max(0, this.doubleJumpSpin - dt * 13);
      this.playerVisual.rotation.x = this.doubleJumpSpin;
    } else {
      const horizSpeed = Math.hypot(p.vx, p.vz);
      this.playerVisual.rotation.x = p.grounded
        ? Math.min(0.14, horizSpeed * 0.015)
        : -p.vy * 0.012;
    }

    const runAmt = p.grounded ? Math.min(1, Math.hypot(p.vx, p.vz) / 4.5) : 0;
    if (p.grounded) {
      const swing = Math.sin(p.runCycle) * 0.78 * runAmt;
      this.leftLegPivot.rotation.x = swing;
      this.rightLegPivot.rotation.x = -swing;
      this.leftArmPivot.rotation.x = -swing * 0.9;
      this.rightArmPivot.rotation.x = swing * 0.9;
      this.playerVisual.position.y =
        Math.abs(Math.cos(p.runCycle)) * 0.08 * runAmt + Math.sin(t * 3.2) * 0.02;
    } else {
      const airPose = p.vy > 0 ? 0.55 : -0.35;
      this.leftLegPivot.rotation.x = airPose;
      this.rightLegPivot.rotation.x = -airPose * 0.65;
      this.leftArmPivot.rotation.x = -1.05;
      this.rightArmPivot.rotation.x = -0.85;
      this.playerVisual.position.y = 0;
    }

    this.scarfTail.rotation.x =
      0.2 + Math.sin(t * 9.5 + p.runCycle) * 0.16 + (p.grounded ? 0 : 0.35);

    // Contact shadow blob directly beneath player on nearest platform
    const heightAbove = p.y - p.shadowY;
    const validShadow =
      p.shadowY > stage.fallY + 0.5 && heightAbove >= -0.2 && heightAbove < 14;
    this.shadowBlob.visible = validShadow;
    if (validShadow) {
      this.shadowBlob.position.set(p.x, p.shadowY + 0.03, p.z);
      const scale = Math.max(0.35, 1.0 - heightAbove * 0.075);
      this.shadowBlob.scale.setScalar(scale);
      (this.shadowBlob.material as THREE.MeshBasicMaterial).opacity = Math.max(
        0.15,
        0.82 - heightAbove * 0.06
      );
    }

    // Update and depth-sort instanced particles (back-to-front for depthWrite: true transparency)
    let activeParticles = 0;
    for (let i = 0; i < this.particles.length; i++) {
      const part = this.particles[i];
      if (part.life <= 0) continue;
      part.life -= dt;
      if (part.life <= 0) {
        part.life = 0;
        continue;
      }
      part.vy -= part.gravity * dt;
      part.x += part.vx * dt;
      part.y += part.vy * dt;
      part.z += part.vz * dt;
      part.rx += dt * 5;
      part.ry += dt * 6;

      const viewZ = camInv[2] * part.x + camInv[6] * part.y + camInv[10] * part.z + camInv[14];
      this.particleSortIndices[activeParticles] = i;
      this.particleSortDepths[activeParticles] = -viewZ;
      activeParticles += 1;
    }

    if (activeParticles === 0) {
      this.particleMesh.count = 0;
      this.particleMesh.visible = false;
    } else {
      for (let i = 1; i < activeParticles; i++) {
        const idx = this.particleSortIndices[i];
        const depth = this.particleSortDepths[i];
        let j = i - 1;
        while (j >= 0 && this.particleSortDepths[j] < depth) {
          this.particleSortIndices[j + 1] = this.particleSortIndices[j];
          this.particleSortDepths[j + 1] = this.particleSortDepths[j];
          j -= 1;
        }
        this.particleSortIndices[j + 1] = idx;
        this.particleSortDepths[j + 1] = depth;
      }

      for (let slot = 0; slot < activeParticles; slot++) {
        const part = this.particles[this.particleSortIndices[slot]];
        const ratio = part.life / part.maxLife;
        const s = part.scale * (0.35 + ratio * 0.65);

        this.tmpPos.set(part.x, part.y, part.z);
        this.tmpEuler.set(part.rx, part.ry, 0, "XYZ");
        this.tmpQuat.setFromEuler(this.tmpEuler);
        this.tmpScale.set(s, s, s);
        this.tmpMatrix.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
        this.particleMesh.setMatrixAt(slot, this.tmpMatrix);
        this.particleMesh.setColorAt(slot, part.color);
        this.particleOpacities[slot] = ratio;
      }

      this.particleMesh.count = activeParticles;
      this.particleMesh.visible = true;
      this.particleMesh.instanceMatrix.needsUpdate = true;
      if (this.particleMesh.instanceColor) {
        this.particleMesh.instanceColor.needsUpdate = true;
      }
      this.particleOpacityAttr.needsUpdate = true;
    }

    // Keep shadow-casting sun centered around the player
    this.sunLight.position.set(p.x + 18, p.y + 30, p.z + 15);
    this.sunLight.target.position.set(p.x, p.y, p.z - 6);
    this.sunLight.target.updateMatrixWorld();

    this.renderer.render(this.scene, this.camera);
  }
}
