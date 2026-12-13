import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LASER_DEMO, PRINTED_DEMO, makeSegment, newProject } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import { tubesToStep } from '../src/core/export/step';
import {
  buildAssemblyStepInputs,
  buildDetailedStep,
  sanitizeStepName,
  tubeToStepInput,
  validateStepShape,
} from '../src/core/export/stepOcct';
import { buildSegmentTubes } from '../src/core/fab/build';
import { resolveTipFeature } from '../src/core/fab/tipFeature';
import { sectionProps } from '../src/core/geometry/section';

function stepReal(v: number): string {
  if (Math.abs(v) < 1e-12) return '0.';
  let s = v.toPrecision(9);
  if (s.includes('e')) s = s.replace('e', 'E');
  if (!s.includes('.') && !s.includes('E')) s += '.';
  return s;
}

async function loadNodeOcct(): Promise<any> {
  const req = createRequire(import.meta.url);
  const jsPath = req.resolve('opencascade.js/dist/opencascade.wasm.js');
  const wasmPath = req.resolve('opencascade.js/dist/opencascade.wasm.wasm');
  const src = fs
    .readFileSync(jsPath, 'utf8')
    .replace(/export default opencascade;\s*$/, 'return opencascade;');
  const init = new Function('require', '__dirname', '__filename', src)(
    req,
    path.dirname(jsPath),
    jsPath,
  );
  return init({ wasmBinary: fs.readFileSync(wasmPath) });
}

function readStepVolumeAndValidity(oc: any, stepBytes: Uint8Array): { valid: boolean; solids: number; volume: number } {
  const p = `/tmp/test_read_${Math.random().toString(36).slice(2)}.step`;
  oc.FS.writeFile(p, stepBytes);
  const docType = new oc.TCollection_ExtendedString_2('MDTV-XCAF', true);
  const doc = new oc.TDocStd_Document(docType);
  const hDoc = new oc.Handle_TDocStd_Document_2(doc);
  const reader = new oc.STEPCAFControl_Reader_1();
  const pathStr = new oc.TCollection_AsciiString_2(p);
  try {
    const ok = reader.Perform_1(pathStr, hDoc);
    if (!ok) {
      throw new Error('STEPCAFControl_Reader failed');
    }
    const xs = reader.Reader();
    const shape = xs.OneShape();
    const valid = validateStepShape(oc, shape);
    let solids = 0;
    const exp = new oc.TopExp_Explorer_2(
      shape,
      oc.TopAbs_ShapeEnum.TopAbs_SOLID,
      oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
    );
    while (exp.More()) {
      solids++;
      exp.Next();
    }
    const props = new oc.GProp_GProps_1();
    oc.BRepGProp.VolumeProperties_1(shape, props, true, false, false);
    const volume = props.Mass();
    props.delete();
    exp.delete();
    shape.delete();
    return { valid, solids, volume };
  } finally {
    try { oc.FS.unlink(p); } catch { /* ignore */ }
    pathStr.delete();
    reader.delete();
    hDoc.delete();
    docType.delete();
  }
}

describe('smooth tube STEP export', () => {
  const tube = { name: 'outer tube', od: 16, id: 13.4, length: 100 };

  it('writes a smooth AP214 manifold solid with connected inner seam', () => {
    const step = tubesToStep([tube], 'outer.step', 'outer');
    expect(step.startsWith('ISO-10303-21;')).toBe(true);
    expect(step).toContain("FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));");
    expect(step).toContain('MANIFOLD_SOLID_BREP');
    expect(step).toContain('CLOSED_SHELL');
    expect(step).toContain('CYLINDRICAL_SURFACE');
    expect(step).toContain('CIRCLE');
    expect(step).toContain('SI_UNIT(.MILLI.,.METRE.)');
    expect((step.match(/ADVANCED_FACE/g) ?? []).length).toBe(4);
    expect(step.length).toBeLessThan(20000);
    expect(step.endsWith('END-ISO-10303-21;\n')).toBe(true);
  });

  it('adds a separate solid for each tube', () => {
    const step = tubesToStep([tube, { ...tube, name: 'inner', od: 13, id: 10.6, length: 120 }], 'assembly.step', 'assembly');
    expect((step.match(/MANIFOLD_SOLID_BREP/g) ?? []).length).toBe(2);
    expect((step.match(/ADVANCED_FACE/g) ?? []).length).toBe(8);
  });

  it('uses the real complete-tube dimensions', () => {
    const project = PRINTED_DEMO();
    const result = designProject(project);
    const fab = buildSegmentTubes(project.segments[0], result.segments[0], { includeTransmission: true });
    const step = tubesToStep([{ name: 'outer', od: fab.outer.od, id: fab.outer.id, length: fab.outer.totalLength }], 'outer.step', 'outer');
    expect(step).toContain(stepReal(fab.outer.totalLength));
    expect(step).toContain(stepReal(fab.outer.od / 2));
  });
});

describe('OpenCascade analytical B-Rep STEP export', () => {
  let oc: any;

  beforeAll(async () => {
    oc = await loadNodeOcct();
  }, 30000);

  it('exports valid analytical chord and radial cuts with exact volume and AP214 metadata', () => {
    const od = 10;
    const id = 7.6;
    const L = 40;
    const solidArea = Math.PI * ((od / 2) ** 2 - (id / 2) ** 2);

    // 1. Chord cuts (shallow and deep)
    const chordCuts = [
      { z: 12, h: 3, g: 0.8, cutAngle: 0, cutType: 'chord' as const },
      { z: 24, h: 4, g: 6.5, cutAngle: Math.PI, cutType: 'chord' as const },
    ];
    const chordBytes = buildDetailedStep(
      oc,
      [{ name: 'Chord_Tube', od, id, length: L, cuts: chordCuts }],
      'chord.step',
    );
    const chordText = new TextDecoder().decode(chordBytes);
    expect(chordText).toContain('ISO-10303-21;');
    expect(chordText).toContain('AUTOMOTIVE_DESIGN');
    expect(chordText).toContain('SI_UNIT(.MILLI.,.METRE.)');
    expect(chordText).toContain('MANIFOLD_SOLID_BREP');
    expect(chordText).toContain('CYLINDRICAL_SURFACE');
    expect(chordText).toContain('PLANE');
    expect(chordText).toContain('Chord_Tube');

    const chordInfo = readStepVolumeAndValidity(oc, chordBytes);
    expect(chordInfo.valid).toBe(true);
    expect(chordInfo.solids).toBe(1);
    const expectedChordVol =
      solidArea * L -
      (solidArea - sectionProps({ od, id }, 'chord', 0.8).area) * 3 -
      (solidArea - sectionProps({ od, id }, 'chord', 6.5).area) * 4;
    expect(chordInfo.volume).toBeCloseTo(expectedChordVol, 2);

    // 2. Radial cut + tip cross-pin hole
    const radialBytes = buildDetailedStep(
      oc,
      [{
        name: 'Radial_Pin_Tube',
        od,
        id,
        length: L,
        cuts: [{ z: 15, h: 2.5, g: 6.0, cutAngle: 0, cutType: 'radial' as const }],
        tip: { holeDiameter: 2.0, holeZ: L - 3, angleDeg: 90 },
      }],
      'radial_pin.step',
    );
    const radialInfo = readStepVolumeAndValidity(oc, radialBytes);
    expect(radialInfo.valid).toBe(true);
    expect(radialInfo.solids).toBe(1);
    const withoutPinVol = solidArea * L - (solidArea - sectionProps({ od, id }, 'radial', 6.0).area) * 2.5;
    expect(radialInfo.volume).toBeLessThan(withoutPinVol);
    expect(radialInfo.volume).toBeGreaterThan(withoutPinVol - 10);
  });

  it('exports the full PRINTED_DEMO proximal assembly, distal tube with transmission slots + cross-pin, and LASER_DEMO', () => {
    const printed = PRINTED_DEMO();
    const printedRes = designProject(printed);

    // Multibody assembly of proximal outer + inner with zOffset distal alignment
    const proxCfg = printed.segments[0];
    const proxFab = buildSegmentTubes(proxCfg, printedRes.segments[0], { includeTransmission: true });
    const proxMax = Math.max(proxFab.outer.totalLength, proxFab.inner.totalLength);
    const proxBytes = buildDetailedStep(
      oc,
      [
        tubeToStepInput('Proximal_Outer', proxFab.outer, proxCfg.tipFeature, proxMax - proxFab.outer.totalLength),
        tubeToStepInput('Proximal_Inner', proxFab.inner, proxCfg.tipFeature, proxMax - proxFab.inner.totalLength),
      ],
      'proximal_assembly.step',
    );
    const proxText = new TextDecoder().decode(proxBytes);
    expect(proxText).toContain('Proximal_Outer');
    expect(proxText).toContain('Proximal_Inner');
    const proxInfo = readStepVolumeAndValidity(oc, proxBytes);
    expect(proxInfo.valid).toBe(true);
    expect(proxInfo.solids).toBe(2);

    // Distal outer tube with 10 chord notches + 276 radial transmission slots + tip cross-pin hole
    const distalCfg = printed.segments[1];
    const distalFab = buildSegmentTubes(distalCfg, printedRes.segments[1], { includeTransmission: true });
    const distalBytes = buildDetailedStep(
      oc,
      [tubeToStepInput('Distal_Outer', distalFab.outer, distalCfg.tipFeature)],
      'distal_outer.step',
    );
    const distalInfo = readStepVolumeAndValidity(oc, distalBytes);
    expect(distalInfo.valid).toBe(true);
    expect(distalInfo.solids).toBe(1);

    // Radial laser-cut nitinol demo
    const laser = LASER_DEMO();
    const laserRes = designProject(laser);
    const laserCfg = laser.segments[0];
    const laserFab = buildSegmentTubes(laserCfg, laserRes.segments[0], { includeTransmission: true });
    const laserBytes = buildDetailedStep(
      oc,
      [tubeToStepInput('Laser_Outer', laserFab.outer, laserCfg.tipFeature)],
      'laser.step',
    );
    const laserInfo = readStepVolumeAndValidity(oc, laserBytes);
    expect(laserInfo.valid).toBe(true);
    expect(laserInfo.solids).toBe(1);
  }, 60000);

  it('sanitizes non-ASCII STEP names, clamps tip features, and aligns rolled multi-segment extensions', () => {
    // 1. Printable 7-bit ASCII check
    expect(sanitizeStepName('Section 1 · outer tube')).toBe('Section 1 - outer tube');
    const asciiBytes = buildDetailedStep(
      oc,
      [{ name: 'Section 1 · outer tube', od: 8, id: 7.344, length: 40, cuts: [] }],
      'ascii_name.step',
    );
    for (let i = 0; i < asciiBytes.length; i++) {
      expect(asciiBytes[i]).toBeLessThanOrEqual(127);
    }
    const asciiText = new TextDecoder().decode(asciiBytes);
    expect(asciiText).toContain('Section_1_-_outer_tube');

    // 2. Tip feature clamping parity with resolveTipFeature
    const tipCfg = { enabled: true, extension: 6, holeDiameter: 2, holeDistance: 0.2, angleDeg: 90 };
    const dummyTube = { od: 8, id: 7.344, totalLength: 56, tipExtension: 6, cuts: [] };
    const clampedInput = tubeToStepInput('Clamped_Tip', dummyTube, tipCfg);
    const resolved = resolveTipFeature(tipCfg, { od: 8, id: 7.344 }, 50);
    expect(clampedInput.tip?.holeZ).toBeCloseTo(resolved!.zH, 9);

    // 3. Multi-segment assembly matching Section 1 (tx=0 + extensions) & Section 2 (tx=87 brickwork + roll)
    const proj = newProject();
    proj.name = 'Multi_Segment_Test';
    const baseS1 = proj.segments[0];
    const s1 = makeSegment({
      name: 'Section 1',
      rollDeg: -22.62,
      activeLength: 82,
      notches: 12,
      outerTube: { od: 8, wall: 0.328, materialId: 'nitinol' },
      innerTube: { od: 6.9, wall: 0.23, materialId: 'nitinol' },
      outerExtension: 162,
      innerExtension: 180,
      minBackbone: 0.15,
      minClearance: 0.05,
      shape: { kind: 'preset', preset: 'constant', kappaMax: 0.01, waypoints: [] },
      transmission: { ...baseS1.transmission, length: 0, pattern: 'solid' },
      tipFeature: { enabled: true, extension: 6, holeDiameter: 2, holeDistance: 2, angleDeg: 90 },
    });

    const s2 = makeSegment({
      name: 'Section 2',
      rollDeg: 55.25,
      activeLength: 63,
      notches: 12,
      outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
      innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
      outerExtension: 213,
      innerExtension: 235,
      minBackbone: 0.15,
      minClearance: 0.05,
      shape: { kind: 'preset', preset: 'constant', kappaMax: 0.012, waypoints: [] },
      transmission: {
        ...baseS1.transmission,
        length: 12,
        pattern: 'brickwork',
        innerPattern: 'same',
        kerf: 0.75,
        pitch: 2,
      },
      tipFeature: { enabled: true, extension: 6, holeDiameter: 2, holeDistance: 2, angleDeg: 90 },
    });

    proj.segments = [s1, s2];
    const res = designProject(proj);
    expect(res.ok).toBe(true);

    const rows = proj.segments.map((cfg, idx) => ({
      cfg,
      res: res.segments[idx],
      full: buildSegmentTubes(cfg, res.segments[idx], { includeTransmission: true }),
    }));
    const asmInputs = buildAssemblyStepInputs(rows);
    expect(asmInputs).toHaveLength(4);

    // Extensions on Section 1 must be preserved even though transmission.length === 0
    expect(asmInputs[0].length).toBeGreaterThan(200);
    expect(asmInputs[1].length).toBeGreaterThan(218);

    // Most proximal tube end starts at z = 0
    expect(Math.min(...asmInputs.map((a) => a.zOffset ?? 0))).toBeCloseTo(0, 6);

    // Within Section 1 and Section 2, outer and inner distal tips align
    expect((asmInputs[0].zOffset ?? 0) + asmInputs[0].length).toBeCloseTo(
      (asmInputs[1].zOffset ?? 0) + asmInputs[1].length,
      6,
    );
    expect((asmInputs[2].zOffset ?? 0) + asmInputs[2].length).toBeCloseTo(
      (asmInputs[3].zOffset ?? 0) + asmInputs[3].length,
      6,
    );

    // Across segments, Section 2's active section starts distally past Section 1's tip
    const s1DistalTip = (asmInputs[0].zOffset ?? 0) + asmInputs[0].length;
    const s2ActiveStart = (asmInputs[2].zOffset ?? 0) + rows[1].full.outerActiveStart;
    expect(s2ActiveStart).toBeCloseTo(s1DistalTip, 6);

    // Cumulative roll rotation
    expect(asmInputs[0].rollDeg).toBeCloseTo(-22.62, 6);
    expect(asmInputs[2].rollDeg).toBeCloseTo(-22.62 + 55.25, 6);

    // Build real OpenCascade assembly STEP and verify validity + 4 solids + 7-bit ASCII
    const asmBytes = buildDetailedStep(oc, asmInputs, 'multi_segment_assembly.step');
    for (let i = 0; i < asmBytes.length; i++) {
      expect(asmBytes[i]).toBeLessThanOrEqual(127);
    }
    const asmInfo = readStepVolumeAndValidity(oc, asmBytes);
    expect(asmInfo.valid).toBe(true);
    expect(asmInfo.solids).toBe(4);
  }, 90000);
});
