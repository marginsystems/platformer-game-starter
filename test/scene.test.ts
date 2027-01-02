import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three";
import { STAGES, samplePlatformPose } from "../src/levels.js";
import { resolveCameraFov as resolveCameraFovFromTier } from "../src/mobile-tier.js";
import {
  BASE_CAMERA_FOV,
  MAX_PORTRAIT_CAMERA_FOV,
  configurePlatformMatrixPolicy,
  freezeStaticObject,
  patchInstancedParticleShader,
  resolveCameraFov
} from "../src/scene.js";

test("resolveCameraFov keeps desktop and invalid aspects unchanged at baseFov (54 deg)", () => {
  assert.equal(BASE_CAMERA_FOV, 54);
  assert.equal(MAX_PORTRAIT_CAMERA_FOV, 76);
  assert.equal(resolveCameraFov, resolveCameraFovFromTier);

  // Desktop / landscape and square viewports remain 100% identical
  assert.equal(resolveCameraFov(54, 16 / 9), 54);
  assert.equal(resolveCameraFov(54, 16 / 10), 54);
  assert.equal(resolveCameraFov(54, 4 / 3), 54);
  assert.equal(resolveCameraFov(54, 1), 54);

  // Invalid / non-positive aspect values safely fall back to baseFov
  assert.equal(resolveCameraFov(54, 0), 54);
  assert.equal(resolveCameraFov(54, -0.5), 54);
  assert.equal(resolveCameraFov(54, Number.NaN), 54);
  assert.equal(resolveCameraFov(54, Number.POSITIVE_INFINITY), 54);
  assert.equal(resolveCameraFov(54, Number.NEGATIVE_INFINITY), 54);
});

test("resolveCameraFov smoothly widens portrait vertical FOV and clamps cleanly at <= 76 deg", () => {
  const aspects = [0.98, 0.9, 0.8, 0.75, 0.68, 9 / 16, 390 / 844, 0.3];
  const fovs = aspects.map((aspect) => resolveCameraFov(54, aspect));

  // Smooth transition just below aspect = 1 (continuous with 54 deg)
  assert.ok(fovs[0] > 54 && fovs[0] < 56, `aspect 0.98 smoothly widens (got ${fovs[0]})`);

  // Tablet portrait (3:4) widens comfortably without hitting cap yet
  const tabletPortrait = resolveCameraFov(54, 3 / 4);
  assert.ok(
    tabletPortrait > 64 && tabletPortrait < 76,
    `3:4 portrait widens smoothly (got ${tabletPortrait})`
  );

  // Tall phone portrait (9:16 and 390x844) clamps cleanly at 76 deg
  assert.equal(resolveCameraFov(54, 9 / 16), 76);
  assert.equal(resolveCameraFov(54, 390 / 844), 76);
  assert.equal(resolveCameraFov(54, 0.2), 76);

  // Monotonically non-decreasing as viewport narrows, always in [54, 76]
  for (let i = 0; i < fovs.length; i++) {
    assert.ok(fovs[i] > 54 && fovs[i] <= 76, `portrait FOV within (54, 76], got ${fovs[i]}`);
    if (i > 0) {
      assert.ok(
        fovs[i] >= fovs[i - 1],
        `monotonic widening: ${fovs[i]} >= ${fovs[i - 1]}`
      );
    }
  }

  // Custom maxFov override is respected and never narrows below baseFov
  assert.equal(resolveCameraFov(54, 0.5, 68), 68);
  assert.equal(resolveCameraFov(54, 0.5, 40), 54);
  assert.equal(resolveCameraFov(54, 0.5, Number.NaN), 76);
});

test("configurePlatformMatrixPolicy freezes only static platforms and keeps moving platforms dynamic across all stages", () => {
  const scene = new THREE.Scene();
  const movingIds: string[] = [];
  const staticIds: string[] = [];

  for (const stage of STAGES) {
    for (const def of stage.platforms) {
      const group = new THREE.Group();
      const cap = new THREE.Mesh(new THREE.BoxGeometry(1, 0.3, 1));
      cap.position.set(0, -0.15, 0);
      const decorGroup = new THREE.Group();
      decorGroup.position.set(1.2, 0, -1.2);
      const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.25, 2, 6));
      pillar.position.set(0, 1, 0);
      decorGroup.add(pillar);
      group.add(cap, decorGroup);
      group.position.set(def.pos[0], def.pos[1], def.pos[2]);

      const isStatic = configurePlatformMatrixPolicy(group, def);
      scene.add(group);

      if (def.motion !== undefined) {
        movingIds.push(def.id);
        assert.equal(isStatic, false, `${def.id} is dynamic`);
        assert.equal(
          group.matrixAutoUpdate,
          true,
          `moving platform ${def.id} must keep matrixAutoUpdate === true`
        );

        // Moving platform translates cleanly when updated on a later frame
        const movedPose = samplePlatformPose(def, 1.25);
        group.position.set(movedPose.x, movedPose.topY, movedPose.z);
        scene.updateMatrixWorld();

        const worldPos = new THREE.Vector3();
        group.getWorldPosition(worldPos);
        assert.ok(
          Math.abs(worldPos.x - movedPose.x) < 1e-5 &&
            Math.abs(worldPos.y - movedPose.topY) < 1e-5 &&
            Math.abs(worldPos.z - movedPose.z) < 1e-5,
          `moving platform ${def.id} world matrix follows sampled pose`
        );

        const capWorld = new THREE.Vector3();
        cap.getWorldPosition(capWorld);
        assert.ok(
          Math.abs(capWorld.x - movedPose.x) < 1e-5 &&
            Math.abs(capWorld.y - (movedPose.topY - 0.15)) < 1e-5 &&
            Math.abs(capWorld.z - movedPose.z) < 1e-5,
          `moving platform ${def.id} child mesh follows parent translation`
        );
      } else {
        staticIds.push(def.id);
        assert.equal(isStatic, true, `${def.id} is static`);
        group.updateMatrixWorld(true);

        // Static platform group and all nested island/decor meshes are frozen
        group.traverse((obj) => {
          assert.equal(
            obj.matrixAutoUpdate,
            false,
            `static platform ${def.id} node has matrixAutoUpdate === false`
          );
        });

        const worldPos = new THREE.Vector3();
        group.getWorldPosition(worldPos);
        assert.ok(
          Math.abs(worldPos.x - def.pos[0]) < 1e-5 &&
            Math.abs(worldPos.y - def.pos[1]) < 1e-5 &&
            Math.abs(worldPos.z - def.pos[2]) < 1e-5,
          `static platform ${def.id} baked world matrix matches def.pos`
        );

        const pillarWorld = new THREE.Vector3();
        pillar.getWorldPosition(pillarWorld);
        assert.ok(
          Math.abs(pillarWorld.x - (def.pos[0] + 1.2)) < 1e-5 &&
            Math.abs(pillarWorld.y - (def.pos[1] + 1)) < 1e-5 &&
            Math.abs(pillarWorld.z - (def.pos[2] - 1.2)) < 1e-5,
          `static platform ${def.id} nested decor child baked accurate world matrix`
        );
      }
    }
  }

  assert.deepEqual(movingIds, [
    "s1-ferry",
    "s2-lift",
    "s2-ferry1",
    "s2-ferry2",
    "s3-bridge",
    "s3-elev"
  ]);
  assert.ok(staticIds.length >= 16, `froze all static platforms (found ${staticIds.length})`);
});

test("frozen static parent container still allows animated children to update world matrices", () => {
  const scene = new THREE.Scene();
  const container = new THREE.Group();
  container.position.set(4, 2, -10);

  const staticBase = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 0.2, 8));
  staticBase.position.set(0, 0.1, 0);
  freezeStaticObject(staticBase);

  const animatedPulseRing = new THREE.Mesh(new THREE.TorusGeometry(0.8, 0.05, 6, 12));
  animatedPulseRing.position.set(0, 0.35, 0);

  container.add(staticBase, animatedPulseRing);
  freezeStaticObject(container);
  scene.add(container);
  container.updateMatrixWorld(true);

  assert.equal(container.matrixAutoUpdate, false);
  assert.equal(staticBase.matrixAutoUpdate, false);
  assert.equal(animatedPulseRing.matrixAutoUpdate, true);

  // Animate pulse ring on a later frame and verify scene.updateMatrixWorld propagates it
  animatedPulseRing.position.y = 1.25;
  animatedPulseRing.scale.setScalar(1.3);
  scene.updateMatrixWorld();

  const ringPos = new THREE.Vector3();
  const ringScale = new THREE.Vector3();
  const ringQuat = new THREE.Quaternion();
  animatedPulseRing.matrixWorld.decompose(ringPos, ringQuat, ringScale);

  assert.ok(Math.abs(ringPos.x - 4) < 1e-5);
  assert.ok(Math.abs(ringPos.y - 3.25) < 1e-5);
  assert.ok(Math.abs(ringPos.z - -10) < 1e-5);
  assert.ok(Math.abs(ringScale.x - 1.3) < 1e-5);
});

test("freezing scene and stageGroup prevents force=true matrixWorld cascade onto frozen static meshes", () => {
  const scene = new THREE.Scene();
  const stageGroup = new THREE.Group();
  const staticMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
  staticMesh.position.set(3, 1, -5);
  const movingGroup = new THREE.Group();
  const movingChild = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
  movingChild.position.set(0, -0.5, 0);
  freezeStaticObject(movingChild);
  movingGroup.add(movingChild);

  stageGroup.add(staticMesh, movingGroup);
  scene.add(stageGroup);
  freezeStaticObject(staticMesh);
  freezeStaticObject(stageGroup);
  freezeStaticObject(scene);
  scene.updateMatrixWorld(true);

  let staticMultiplyCalls = 0;
  const origMultiply = staticMesh.matrixWorld.multiplyMatrices.bind(staticMesh.matrixWorld);
  staticMesh.matrixWorld.multiplyMatrices = (a, b) => {
    staticMultiplyCalls += 1;
    return origMultiply(a, b);
  };

  // Next frames update movingGroup + its frozen child without triggering staticMesh matrixWorld updates
  movingGroup.position.set(2, 4, -8);
  scene.updateMatrixWorld();
  assert.equal(staticMultiplyCalls, 0, "frozen static mesh skipped matrixWorld multiply");

  const childWorld = new THREE.Vector3();
  movingChild.getWorldPosition(childWorld);
  assert.ok(Math.abs(childWorld.x - 2) < 1e-5);
  assert.ok(Math.abs(childWorld.y - 3.5) < 1e-5);
  assert.ok(Math.abs(childWorld.z - -8) < 1e-5);
});

test("patchInstancedParticleShader injects aOpacity cleanly into MeshBasicMaterial shaders and validates anchors", () => {
  const shader = {
    vertexShader: THREE.ShaderLib.basic.vertexShader,
    fragmentShader: THREE.ShaderLib.basic.fragmentShader
  };
  patchInstancedParticleShader(shader);

  assert.ok(shader.vertexShader.includes("attribute float aOpacity;"));
  assert.ok(shader.vertexShader.includes("varying float vInstanceOpacity;"));
  assert.ok(shader.vertexShader.includes("vInstanceOpacity = aOpacity;"));
  assert.ok(shader.fragmentShader.includes("varying float vInstanceOpacity;"));
  assert.ok(shader.fragmentShader.includes("diffuseColor.a *= vInstanceOpacity;"));

  assert.throws(
    () =>
      patchInstancedParticleShader({
        vertexShader: "void main() {}",
        fragmentShader: "void main() {}"
      }),
    /Unexpected MeshBasicMaterial shader anchors/
  );
});
