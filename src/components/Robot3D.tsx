import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { Project, RobotResult, SegmentConfig, SegmentResult } from '../core/types';
import { assembleRobot } from '../core/design/robot';
import { buildCosseratAssembly } from '../core/cosserat/assembly';
import { buildSegmentTubes, type SegmentFab, type TubeBuild } from '../core/fab/build';
import type { CosseratResult, SolverMode } from '../core/cosserat/solver';
import type { CosseratPhysicsMode } from '../state/useCosserat';
import { IconButton, Segmented, Toggle } from './ui';

import { SEGMENT_COLORS as COLORS } from '../lib/colors';

export function mapActiveTubeArc(
  z: number,
  activeBase: number,
  activeTubeLength: number,
  curveLen: number,
): { region: 'back' | 'active' | 'tip'; value: number } {
  if (z <= activeBase) {
    return { region: 'back', value: activeBase - z };
  }
  if (z <= activeBase + activeTubeLength) {
    const t = (z - activeBase) / Math.max(1e-6, activeTubeLength);
    return { region: 'active', value: t * curveLen };
  }
  return { region: 'tip', value: z - (activeBase + activeTubeLength) };
}

const fabCache = new WeakMap<SegmentConfig, { res: SegmentResult; fab: SegmentFab }>();
function getCachedSegmentTubes(cfg: SegmentConfig, res: SegmentResult): SegmentFab {
  const hit = fabCache.get(cfg);
  if (hit && hit.res === res) return hit.fab;
  const fab = buildSegmentTubes(cfg, res, { includeTransmission: true });
  fabCache.set(cfg, { res, fab });
  return fab;
}

interface Props {
  project: Project;
  result: RobotResult;
  fraction: number;
  selectedSegmentId: string;
  onSelectSegment: (id: string) => void;
  solverMode: SolverMode;
  cosserat: CosseratResult | null;
  theme: 'light' | 'dark';
  viewContext?: 'robot' | 'stiffness';
  bendingMode?: CosseratPhysicsMode;
  onBendingModeChange?: (m: CosseratPhysicsMode) => void;
  gravityEnabled?: boolean;
  onGravityChange?: (v: boolean) => void;
  cosseratPending?: boolean;
  cosseratError?: string | null;
  /** Tip force arrow, in world coordinates. */
  tipForce?: { vector: [number, number, number]; magnitude: number };
  /** Unloaded tip position for the baseline marker and displacement line. */
  baselineTip?: [number, number, number];
  /** Unloaded centreline, drawn as a dashed ghost. */
  baselineShape?: [number, number, number][];
}

export function Robot3D({
  project, result, fraction, selectedSegmentId, onSelectSegment,
  solverMode, cosserat, theme,
  viewContext = 'robot', bendingMode = 'analytic', onBendingModeChange,
  gravityEnabled = false, onGravityChange, cosseratPending = false, cosseratError = null,
  tipForce, baselineTip, baselineShape,
}: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const robotGroupRef = useRef<THREE.Group | null>(null);
  const gridRef = useRef<THREE.GridHelper | null>(null);
  const groundMatRef = useRef<THREE.ShadowMaterial | null>(null);
  const axesRef = useRef<THREE.Group | null>(null);
  const fitRef = useRef<(() => void) | null>(null);
  const viewRef = useRef<((preset: 'iso' | 'front' | 'side' | 'top') => void) | null>(null);
  const [autoRotate, setAutoRotate] = useState(false);
  const [showGrid, setShowGrid] = useState(true);
  const [showAxes, setShowAxes] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const analyticAssembly = useMemo(
    () => assembleRobot(project, result.segments, { fraction }),
    [project, result.segments, fraction],
  );
  const cosseratAssembly = useMemo(
    () => (solverMode === 'cosserat' && cosserat ? buildCosseratAssembly(project, result, cosserat) : null),
    [solverMode, cosserat, project, result],
  );
  const assembly = cosseratAssembly ?? analyticAssembly;
  const assemblyRef = useRef(assembly);
  assemblyRef.current = assembly;

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch (e) {
      setError('WebGL is not available in this browser.');
      return;
    }
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    renderer.setSize(mount.clientWidth, mount.clientHeight);
    renderer.setClearColor(0x000000, 0);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.02;
    mount.appendChild(renderer.domElement);
    rendererRef.current = renderer;

    const scene = new THREE.Scene();
    sceneRef.current = scene;
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new RoomEnvironment();
    scene.environment = pmrem.fromScene(envScene, 0.04).texture;
    envScene.dispose();
    pmrem.dispose();
    const camera = new THREE.PerspectiveCamera(38, mount.clientWidth / mount.clientHeight, 0.1, 5000);
    camera.up.set(0, 0, 1);
    camera.position.set(80, -110, 70);
    cameraRef.current = camera;

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.rotateSpeed = 0.9;
    controls.zoomSpeed = 1.1;
    controls.target.set(0, 0, 30);
    controlsRef.current = controls;

    const hemi = new THREE.HemisphereLight(0xffffff, 0x8fa4bb, 0.8);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 2.6);
    key.position.set(130, -170, 250);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -300;
    key.shadow.camera.right = 300;
    key.shadow.camera.top = 300;
    key.shadow.camera.bottom = -300;
    key.shadow.camera.near = 1;
    key.shadow.camera.far = 900;
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.6;
    const keyTarget = new THREE.Object3D();
    keyTarget.position.set(0, 0, 40);
    scene.add(keyTarget);
    key.target = keyTarget;
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xbfd4ff, 1.25);
    fill.position.set(-160, 140, 90);
    scene.add(fill);
    const rim = new THREE.DirectionalLight(0xffffff, 1.1);
    rim.position.set(-180, 130, 210);
    scene.add(rim);

    const dark = theme === 'dark';
    const groundMat = new THREE.ShadowMaterial({ color: dark ? 0x000000 : 0x1c1c1e, opacity: dark ? 0.42 : 0.14 });
    groundMatRef.current = groundMat;
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(340, 72),
      groundMat,
    );
    ground.position.z = -0.12;
    ground.receiveShadow = true;
    scene.add(ground);

    const grid = new THREE.GridHelper(400, 40, dark ? 0x2e3138 : 0xd4d7dc, dark ? 0x1d1f24 : 0xe6e8eb);
    grid.rotation.x = Math.PI / 2;
    (grid.material as THREE.Material).transparent = true;
    (grid.material as THREE.Material).opacity = dark ? 0.5 : 0.38;
    gridRef.current = grid;
    scene.add(grid);

    const axes = new THREE.Group();
    const mkAxis = (dir: THREE.Vector3, color: number) => {
      const arrow = new THREE.ArrowHelper(dir, new THREE.Vector3(0, 0, 0), 14, color, 4, 2.5);
      axes.add(arrow);
    };
    mkAxis(new THREE.Vector3(1, 0, 0), 0xef4444);
    mkAxis(new THREE.Vector3(0, 1, 0), 0x22c55e);
    mkAxis(new THREE.Vector3(0, 0, 1), 0x3b82f6);
    axesRef.current = axes;
    scene.add(axes);

    const group = new THREE.Group();
    robotGroupRef.current = group;
    scene.add(group);

    let raf = 0;
    const animate = () => {
      raf = requestAnimationFrame(animate);
      controls.autoRotateSpeed = 1.2;
      controls.update();
      renderer.render(scene, camera);
    };
    animate();

    const ro = new ResizeObserver(() => {
      const w = mount.clientWidth;
      const h = mount.clientHeight;
      if (w < 10 || h < 10) return;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    });
    ro.observe(mount);

    const setView = (preset: 'iso' | 'front' | 'side' | 'top') => {
      const current = assemblyRef.current;
      if (!current.worldShape.length) return;
      const box = new THREE.Box3();
      const liveGroup = robotGroupRef.current;
      if (liveGroup && liveGroup.children.length) box.setFromObject(liveGroup);
      if (box.isEmpty()) {
        for (const p of current.worldShape) box.expandByPoint(new THREE.Vector3(p[0], p[1], p[2]));
      }
      if (box.isEmpty()) return;
      const center = box.getCenter(new THREE.Vector3());
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      const r = Math.max(8, sphere.radius);
      const dirs = {
        iso: new THREE.Vector3(1.15, -1.6, 0.8),
        front: new THREE.Vector3(0.02, -1.9, 0.22),
        side: new THREE.Vector3(1.9, 0.02, 0.22),
        top: new THREE.Vector3(0.01, 0.01, 2.0),
      };
      const dir = dirs[preset].clone().normalize();
      controls.target.copy(center);
      camera.position.copy(center.clone().add(dir.multiplyScalar(r * 3.15)));
      camera.near = Math.max(0.05, r * 0.01);
      camera.far = r * 40;
      camera.updateProjectionMatrix();
      controls.update();
    };
    const fit = () => setView('iso');
    fitRef.current = fit;
    viewRef.current = setView;
    fit();

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      controls.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === mount) mount.removeChild(renderer.domElement);
      scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const m = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(m)) m.forEach((mm) => mm.dispose());
        else m?.dispose();
      });
      sceneRef.current = null;
      rendererRef.current = null;
      cameraRef.current = null;
      controlsRef.current = null;
      robotGroupRef.current = null;
      gridRef.current = null;
      groundMatRef.current = null;
      axesRef.current = null;
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Rebuild robot geometry
  useEffect(() => {
    const group = robotGroupRef.current;
    if (!group) return;
    while (group.children.length) {
      const child = group.children.pop()!;
      const mesh = child as THREE.Mesh;
      mesh.geometry?.dispose();
      const m = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(m)) m.forEach((mm) => mm.dispose());
      else m?.dispose();
    }
    const enabled = project.segments.filter((s) => s.enabled);
    assembly.worldSegments.forEach((seg) => {
      const idx = enabled.findIndex((s) => s.id === seg.segmentId);
      const cfg = enabled[idx];
      if (!cfg) return;
      const selected = cfg.id === selectedSegmentId;
      const pts: THREE.Vector3[] = seg.points.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
      if (pts.length < 2) return;
      const res = result.segments.find((r) => r.segmentId === cfg.id);
      if (!res) return;
      const fab = getCachedSegmentTubes(cfg, res);
      const colorBase = new THREE.Color(COLORS[idx % COLORS.length]);
      const baseQ = new THREE.Quaternion(seg.base.quaternion[0], seg.base.quaternion[1], seg.base.quaternion[2], seg.base.quaternion[3]).normalize();
      const baseT = new THREE.Vector3(0, 0, 1).applyQuaternion(baseQ).normalize();
      const baseN = new THREE.Vector3(1, 0, 0).applyQuaternion(baseQ).normalize();
      const segIndex = assembly.worldSegments.findIndex((w) => w.segmentId === seg.segmentId);
      const basePoint = new THREE.Vector3(seg.base.position[0], seg.base.position[1], seg.base.position[2]);
      // Upstream centreline (robot base -> this segment's base) with exact forward tangents: each
      // segment's base tangent at its start, central differences inside (exact on an arc), and
      // the next segment's base tangent at its end. Tangents from chords would tilt everything
      // swept behind the robot base by half a chord angle relative to segment 1's own tubes.
      const fwd: { p: THREE.Vector3; T: THREE.Vector3 }[] = [];
      const pushFwd = (p: THREE.Vector3, T: THREE.Vector3) => {
        const prev = fwd[fwd.length - 1];
        if (prev && prev.p.distanceTo(p) < 1e-9) prev.T = T;
        else fwd.push({ p, T });
      };
      for (let k = 0; k < Math.max(0, segIndex); k++) {
        const ws = assembly.worldSegments[k];
        const q = ws.base.quaternion;
        const segT = new THREE.Vector3(0, 0, 1).applyQuaternion(new THREE.Quaternion(q[0], q[1], q[2], q[3]).normalize()).normalize();
        const P = ws.points.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
        for (let i = 0; i < P.length - 1; i++) {
          const T = i === 0 ? segT : P[i + 1].clone().sub(P[i - 1]).normalize();
          pushFwd(P[i], T);
        }
      }
      pushFwd(basePoint.clone(), baseT.clone());
      const backward = fwd.reverse();
      const backwardPts: THREE.Vector3[] = backward.map((f) => f.p.clone());
      const backwardCum: number[] = [0];
      for (let i = 1; i < backwardPts.length; i++) backwardCum.push(backwardCum[i - 1] + backwardPts[i].distanceTo(backwardPts[i - 1]));
      const backwardLen = backwardCum[backwardCum.length - 1] ?? 0;
      const backwardFrames: { s: number; p: THREE.Vector3; T: THREE.Vector3; N: THREE.Vector3; B: THREE.Vector3 }[] = [];
      let backPrevT = baseT.clone();
      let backN = baseN.clone();
      for (let i = 0; i < backwardPts.length; i++) {
        // Forward centreline tangent at this point, so the frame matches the active section at d=0.
        const T = i === 0 ? baseT.clone() : backward[i].T.clone();
        if (i > 0) {
          const q = new THREE.Quaternion().setFromUnitVectors(backPrevT, T);
          backN.applyQuaternion(q);
        }
        backN.sub(T.clone().multiplyScalar(backN.dot(T))).normalize();
        const B = new THREE.Vector3().crossVectors(T, backN).normalize();
        backwardFrames.push({ s: backwardCum[i], p: backwardPts[i].clone(), T, N: backN.clone(), B });
        backPrevT = T;
      }
      const backwardFrameAt = (distance: number) => {
        if (backwardFrames.length === 0) {
          return { p: basePoint.clone().addScaledVector(baseT, -distance), T: baseT.clone(), N: baseN.clone(), B: new THREE.Vector3().crossVectors(baseT, baseN).normalize() };
        }
        if (distance >= backwardLen) {
          const last = backwardFrames[backwardFrames.length - 1];
          return {
            p: last.p.clone().addScaledVector(last.T, -(distance - backwardLen)),
            T: last.T.clone(),
            N: last.N.clone(),
            B: last.B.clone(),
          };
        }
        const clamped = Math.max(0, distance);
        let j = 1;
        while (j < backwardFrames.length - 1 && backwardFrames[j].s < clamped) j++;
        const a = backwardFrames[j - 1];
        const b = backwardFrames[j] ?? a;
        const w = b.s > a.s ? (clamped - a.s) / (b.s - a.s) : 0;
        return {
          p: a.p.clone().lerp(b.p, w),
          T: a.T.clone().lerp(b.T, w).normalize(),
          N: a.N.clone().lerp(b.N, w).normalize(),
          B: a.B.clone().lerp(b.B, w).normalize(),
        };
      };
      const cum: number[] = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + pts[i].distanceTo(pts[i - 1]));
      const frames: { s: number; p: THREE.Vector3; T: THREE.Vector3; N: THREE.Vector3; B: THREE.Vector3 }[] = [];
      let prevT = baseT.clone();
      let transportedN = baseN.clone();
      for (let i = 0; i < pts.length; i++) {
        const T = i === 0 ? baseT.clone() : pts[i].clone().sub(pts[i - 1]).normalize();
        if (i > 0) {
          const q = new THREE.Quaternion().setFromUnitVectors(prevT, T);
          transportedN.applyQuaternion(q);
        }
        transportedN.sub(T.clone().multiplyScalar(transportedN.dot(T))).normalize();
        const B = new THREE.Vector3().crossVectors(T, transportedN).normalize();
        frames.push({ s: cum[i], p: pts[i].clone(), T, N: transportedN.clone(), B });
        prevT = T;
      }
      const frameAt = (s: number) => {
        const clamped = Math.max(0, Math.min(cum[cum.length - 1], s));
        let j = 1;
        while (j < frames.length - 1 && frames[j].s < clamped) j++;
        const a = frames[j - 1];
        const b = frames[j] ?? a;
        const w = b.s > a.s ? (clamped - a.s) / (b.s - a.s) : 0;
        return {
          p: a.p.clone().lerp(b.p, w),
          T: a.T.clone().lerp(b.T, w).normalize(),
          N: a.N.clone().lerp(b.N, w).normalize(),
          B: a.B.clone().lerp(b.B, w).normalize(),
        };
      };
      const curveLen = cum[cum.length - 1] ?? res.activeTubeLength;
      const makeDeformed = (tube: TubeBuild, activeBase: number) => {
        const pos = tube.mesh.positions;
        const out = new Float32Array(pos.length);
        const colors = new Float32Array(pos.length);
        const dark = colorBase.clone().multiplyScalar(0.72).lerp(new THREE.Color('#334155'), 0.18);
        for (let i = 0; i < pos.length; i += 3) {
          const x = pos[i];
          const y = pos[i + 1];
          const z = pos[i + 2];
          let world: THREE.Vector3;
          let c = colorBase;
          const mapped = mapActiveTubeArc(z, activeBase, res.activeTubeLength, curveLen);
          if (mapped.region === 'back') {
            const back = backwardFrameAt(mapped.value);
            world = back.p.clone().addScaledVector(back.N, x).addScaledVector(back.B, y);
            c = dark;
          } else if (mapped.region === 'active') {
            const f = frameAt(mapped.value);
            world = f.p.clone().addScaledVector(f.N, x).addScaledVector(f.B, y);
          } else {
            const last = frames[frames.length - 1];
            world = last.p.clone().addScaledVector(last.T, mapped.value).addScaledVector(last.N, x).addScaledVector(last.B, y);
          }
          out[i] = world.x; out[i + 1] = world.y; out[i + 2] = world.z;
          colors[i] = c.r; colors[i + 1] = c.g; colors[i + 2] = c.b;
        }
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(out, 3));
        geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
        geometry.setIndex(new THREE.Uint32BufferAttribute(new Uint32Array(tube.mesh.triangles), 1));
        geometry.computeVertexNormals();
        const mat = new THREE.MeshPhysicalMaterial({
          vertexColors: true,
          roughness: 0.34,
          metalness: 0.1,
          clearcoat: 0.35,
          clearcoatRoughness: 0.42,
          transparent: !selected,
          opacity: selected ? 1 : 0.42,
          depthWrite: selected,
          envMapIntensity: 1.1,
          side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geometry, mat);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        group.add(mesh);
      };
      makeDeformed(fab.outer, fab.outerActiveStart);
      makeDeformed(fab.inner, fab.innerActiveStart);
    });


    // Tip-load overlays: unloaded ghost, baseline tip, displacement and force arrow.
    if (baselineShape && baselineShape.length > 1) {
      const ghostPts = baselineShape.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
      const ghostGeo = new THREE.BufferGeometry().setFromPoints(ghostPts);
      const ghost = new THREE.Line(
        ghostGeo,
        new THREE.LineDashedMaterial({ color: 0x94a3b8, dashSize: 2.2, gapSize: 1.6, transparent: true, opacity: 0.72 }),
      );
      ghost.computeLineDistances();
      group.add(ghost);
    }
    const loadedTip = assembly.worldSegments[assembly.worldSegments.length - 1]?.tip;
    if (baselineTip) {
      const base = new THREE.Vector3(baselineTip[0], baselineTip[1], baselineTip[2]);
      const marker = new THREE.Mesh(
        new THREE.SphereGeometry(1.1, 10, 8),
        new THREE.MeshBasicMaterial({ color: 0x94a3b8, transparent: true, opacity: 0.8 }),
      );
      marker.position.copy(base);
      group.add(marker);
      if (loadedTip) {
        const loaded = new THREE.Vector3(loadedTip[0], loadedTip[1], loadedTip[2]);
        const dispGeo = new THREE.BufferGeometry().setFromPoints([base, loaded]);
        const disp = new THREE.Line(
          dispGeo,
          new THREE.LineDashedMaterial({ color: 0xf59e0b, dashSize: 1.5, gapSize: 1.1, transparent: true, opacity: 0.85 }),
        );
        disp.computeLineDistances();
        group.add(disp);
      }
    }
    if (tipForce && loadedTip) {
      const dir = new THREE.Vector3(...tipForce.vector);
      if (dir.lengthSq() > 1e-12) {
        const origin = new THREE.Vector3(loadedTip[0], loadedTip[1], loadedTip[2]);
        const arrow = new THREE.ArrowHelper(dir.normalize(), origin, 22, 0xf59e0b, 5.5, 3.2);
        const line = arrow.line.material as THREE.LineBasicMaterial;
        line.transparent = true;
        line.opacity = 0.95;
        group.add(arrow);
      }
    }

  }, [assembly, project.segments, selectedSegmentId, tipForce, baselineTip, baselineShape]);

  useEffect(() => {
    if (controlsRef.current) controlsRef.current.autoRotate = autoRotate;
  }, [autoRotate]);

  useEffect(() => {
    if (gridRef.current) gridRef.current.visible = showGrid;
  }, [showGrid]);

  useEffect(() => {
    if (axesRef.current) axesRef.current.visible = showAxes;
  }, [showAxes]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    const dark = theme === 'dark';
    if (groundMatRef.current) {
      groundMatRef.current.color.setHex(dark ? 0x000000 : 0x1c1c1e);
      groundMatRef.current.opacity = dark ? 0.42 : 0.14;
      groundMatRef.current.needsUpdate = true;
    }
    const oldGrid = gridRef.current;
    if (oldGrid) {
      scene.remove(oldGrid);
      oldGrid.geometry.dispose();
      const gm = oldGrid.material;
      if (Array.isArray(gm)) gm.forEach((m) => m.dispose());
      else gm.dispose();
    }
    const nextGrid = new THREE.GridHelper(400, 40, dark ? 0x2e3138 : 0xd4d7dc, dark ? 0x1d1f24 : 0xe6e8eb);
    nextGrid.rotation.x = Math.PI / 2;
    (nextGrid.material as THREE.Material).transparent = true;
    (nextGrid.material as THREE.Material).opacity = dark ? 0.5 : 0.38;
    nextGrid.visible = showGrid;
    gridRef.current = nextGrid;
    scene.add(nextGrid);
  }, [theme, showGrid]);

  return (
    <div className="canvas-wrap" ref={mountRef}>
      {error && (
        <div className="empty-state"><div className="big">3D preview unavailable</div><p>{error}</p></div>
      )}
      {!error && assembly.worldShape.length === 0 && (
        <div className="empty-state" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
          <div className="big">Nothing to preview yet</div>
          <p>Complete the segment design to see the actuated robot.</p>
        </div>
      )}
      <div className="view-overlay" style={{ pointerEvents: 'none', right: 10 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 10, width: '100%' }}>
          <div className="overlay-card scene-legend">
            {project.segments.filter((s) => s.enabled).map((s, i) => {
              const ss = assembly.worldSegments.find((w) => w.segmentId === s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  className="item"
                  style={{ pointerEvents: 'auto', background: 'none', border: 'none', padding: 0, cursor: 'pointer', opacity: s.id === selectedSegmentId ? 1 : 0.75 }}
                  onClick={() => onSelectSegment(s.id)}
                >
                  <span className="line" style={{ background: COLORS[i % COLORS.length] }} />
                  <span style={{ fontWeight: s.id === selectedSegmentId ? 600 : 400 }}>{s.name}</span>
                  <span className="faint">{ss ? `${s.notches} notches` : ''}</span>
                  <span className="faint">{`${s.activeLength.toFixed(0)} mm`}</span>
                </button>
              );
            })}
            <div className="item faint" style={{ marginTop: 2 }}>drag to orbit · scroll to zoom</div>
          </div>

          {viewContext === 'robot' && onBendingModeChange && (
            <div className="overlay-card scene-hud" style={{ pointerEvents: 'auto' }}>
              <div className="flex gap8" style={{ flexWrap: 'wrap' }}>
                <Segmented
                  value={bendingMode}
                  onChange={onBendingModeChange}
                  options={[
                    { value: 'analytic', label: 'Analytic' },
                    { value: 'cosserat2d', label: 'Cosserat 2D' },
                    { value: 'cosserat3d', label: 'Cosserat 3D' },
                  ]}
                />
                {onGravityChange && (
                  <Toggle
                    label="Gravity"
                    checked={bendingMode === 'cosserat3d' && gravityEnabled}
                    onChange={onGravityChange}
                    disabled={bendingMode !== 'cosserat3d'}
                    hint="Include self-weight in 3D Cosserat solve"
                  />
                )}
              </div>
              {bendingMode !== 'analytic' && (
                <div className={`solver-status ${cosseratError ? 'error' : cosseratPending ? 'pending' : cosserat?.converged ? 'ok' : cosserat ? 'warn' : ''}`}>
                  <span className="solver-dot" />
                  <span>
                    {cosseratPending
                      ? 'Solving Cosserat WASM…'
                      : cosseratError
                        ? cosseratError
                        : cosserat
                          ? `${cosserat.converged ? 'Converged' : 'Best effort'} · ${cosserat.iterations} it · ${cosserat.solveTimeMs.toFixed(0)} ms`
                          : 'Waiting for design…'}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="view-note">
        <div className="legend">
          <span><span className="swatch" style={{ background: '#1e293b' }} />actual notched tube</span>
          <span className="faint">transmission grooves + notch cuts · ghosted tubes are unselected</span>
        </div>
        <div className="grow" />
        <div className="scene-viewbar">
          <span className="lbl">View</span>
          <button type="button" className="btn xs ghost" onClick={() => viewRef.current?.('iso')}>Iso</button>
          <button type="button" className="btn xs ghost" onClick={() => viewRef.current?.('front')}>Front</button>
          <button type="button" className="btn xs ghost" onClick={() => viewRef.current?.('side')}>Side</button>
          <button type="button" className="btn xs ghost" onClick={() => viewRef.current?.('top')}>Top</button>
          <span className="sep" />
          <button type="button" className={`btn xs ghost ${showGrid ? 'on' : ''}`} onClick={() => setShowGrid((v) => !v)}>Grid</button>
          <button type="button" className={`btn xs ghost ${showAxes ? 'on' : ''}`} onClick={() => setShowAxes((v) => !v)}>Axes</button>
        </div>
        <IconButton icon="rotate" label={autoRotate ? 'Stop rotation' : 'Auto-rotate'} size="sm" active={autoRotate} onClick={() => setAutoRotate(!autoRotate)} />
        <IconButton icon="target" label="Fit view" size="sm" onClick={() => fitRef.current?.()} />
      </div>
    </div>
  );
}
