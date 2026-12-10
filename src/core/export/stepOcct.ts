import type { MeshNotch } from '../fab/tubeMesh';
import { resolveTipFeature } from '../fab/tipFeature';
import type { TipFeatureConfig } from '../types';

export interface StepCut {
  z: number;
  h: number;
  g: number;
  cutAngle: number;
  cutType: 'radial' | 'chord';
}

export interface StepTip {
  holeDiameter: number;
  holeDistance?: number;
  holeZ?: number;
  angleDeg: number;
}

export interface StepTubeInput {
  name: string;
  od: number;
  id: number;
  length: number;
  cuts: StepCut[];
  tip?: StepTip;
  /** Optional axial translation in assembly coordinates, mm */
  zOffset?: number;
}

const TAU = Math.PI * 2;

function makeCutTool(oc: any, tube: { od: number; id: number }, cut: StepCut): any | null {
  const Ro = tube.od / 2;
  const margin = Math.max(1.0, Ro * 0.25);
  const h = cut.h;
  const z0 = cut.z - h / 2;
  if (!(h > 1e-6) || !(cut.g > 1e-6)) return null;

  if (cut.cutType === 'chord') {
    const g = Math.min(cut.g, 2 * Ro - 1e-5);
    const c = Ro - g;
    const dx = Ro + margin - c;
    const dy = 2 * (Ro + margin);
    if (!(dx > 1e-6)) return null;

    const ca = Math.cos(cut.cutAngle);
    const sa = Math.sin(cut.cutAngle);
    const ox = c * ca + (Ro + margin) * sa;
    const oy = c * sa - (Ro + margin) * ca;
    const p = new oc.gp_Pnt_3(ox, oy, z0);
    const zDir = new oc.gp_Dir_4(0, 0, 1);
    const xDir = new oc.gp_Dir_4(ca, sa, 0);
    const ax = new oc.gp_Ax2_2(p, zDir, xDir);
    const box = new oc.BRepPrimAPI_MakeBox_4(ax, dx, dy, h);
    const shape = box.Shape();
    box.delete();
    ax.delete();
    xDir.delete();
    zDir.delete();
    p.delete();
    return shape;
  }

  // Analytical radial sector cut using BRepPrimAPI_MakeCylinder_4 (or _3 for full revolution)
  const th = Math.min(Math.PI, cut.g / Ro);
  if (!(th > 1e-6)) return null;
  const rOut = Ro + margin;
  const span = 2 * th;

  if (span >= TAU - 1e-5) {
    const p = new oc.gp_Pnt_3(0, 0, z0);
    const zDir = new oc.gp_Dir_4(0, 0, 1);
    const ax = new oc.gp_Ax2_3(p, zDir);
    const cyl = new oc.BRepPrimAPI_MakeCylinder_3(ax, rOut, h);
    const shape = cyl.Shape();
    cyl.delete();
    ax.delete();
    zDir.delete();
    p.delete();
    return shape;
  }

  const start = cut.cutAngle - th;
  const p = new oc.gp_Pnt_3(0, 0, z0);
  const zDir = new oc.gp_Dir_4(0, 0, 1);
  const xDir = new oc.gp_Dir_4(Math.cos(start), Math.sin(start), 0);
  const ax = new oc.gp_Ax2_2(p, zDir, xDir);
  const cyl = new oc.BRepPrimAPI_MakeCylinder_4(ax, rOut, h, span);
  const shape = cyl.Shape();
  cyl.delete();
  ax.delete();
  xDir.delete();
  zDir.delete();
  p.delete();
  return shape;
}

function makeTipHoleTool(oc: any, Ro: number, L: number, tip: StepTip): any | null {
  if (!(tip.holeDiameter > 0)) return null;
  const holeR = tip.holeDiameter / 2;
  const zH = tip.holeZ ?? L - Math.min(tip.holeDistance ?? 2, L - 0.5);
  const angle = (tip.angleDeg * Math.PI) / 180;
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);
  const half = Ro + 2;
  const origin = new oc.gp_Pnt_3(-ca * half, -sa * half, zH);
  const dir = new oc.gp_Dir_4(ca, sa, 0);
  const ax = new oc.gp_Ax2_3(origin, dir);
  const cyl = new oc.BRepPrimAPI_MakeCylinder_3(ax, holeR, 2 * half);
  const shape = cyl.Shape();
  cyl.delete();
  ax.delete();
  dir.delete();
  origin.delete();
  return shape;
}

function applyBatchCut(oc: any, baseShape: any, tools: any[]): any {
  if (tools.length === 0) return baseShape;
  const args = new oc.TopTools_ListOfShape_1();
  args.Append_1(baseShape);
  const toolList = new oc.TopTools_ListOfShape_1();
  for (const t of tools) toolList.Append_1(t);

  const cutOp = new oc.BRepAlgoAPI_Cut_1();
  cutOp.SetArguments(args);
  cutOp.SetTools(toolList);
  cutOp.Build();

  let next = baseShape;
  if (cutOp.IsDone()) {
    next = cutOp.Shape();
    baseShape.delete();
  }
  cutOp.delete();
  toolList.delete();
  args.delete();
  return next;
}

function buildTubeSolid(
  oc: any,
  tube: StepTubeInput,
  onProgress?: (done: number, total: number) => void,
): any {
  const Ro = tube.od / 2;
  const Ri = Math.max(0, tube.id / 2);
  const L = Math.max(0.1, tube.length);

  const outerMaker = new oc.BRepPrimAPI_MakeCylinder_1(Ro, L);
  let shape = outerMaker.Shape();
  outerMaker.delete();

  if (Ri > 1e-6) {
    const pIn = new oc.gp_Pnt_3(0, 0, -1);
    const dIn = new oc.gp_Dir_4(0, 0, 1);
    const axIn = new oc.gp_Ax2_3(pIn, dIn);
    const innerMaker = new oc.BRepPrimAPI_MakeCylinder_3(axIn, Ri, L + 2);
    const innerShape = innerMaker.Shape();
    const tubeOp = new oc.BRepAlgoAPI_Cut_3(shape, innerShape);
    if (tubeOp.IsDone()) {
      const next = tubeOp.Shape();
      shape.delete();
      shape = next;
    }
    tubeOp.delete();
    innerShape.delete();
    innerMaker.delete();
    axIn.delete();
    dIn.delete();
    pIn.delete();
  }

  const hasTip = !!(tube.tip && tube.tip.holeDiameter > 0);
  const totalFeatures = tube.cuts.length + (hasTip ? 1 : 0);
  const tools: any[] = [];
  try {
    for (let i = 0; i < tube.cuts.length; i++) {
      const tool = makeCutTool(oc, { od: tube.od, id: tube.id }, tube.cuts[i]);
      if (tool) tools.push(tool);
      if ((i + 1) % 25 === 0 || i + 1 === tube.cuts.length) {
        onProgress?.(Math.min(i + 1, Math.max(1, totalFeatures - 1)), Math.max(1, totalFeatures));
      }
    }
    if (hasTip && tube.tip) {
      const holeTool = makeTipHoleTool(oc, Ro, L, tube.tip);
      if (holeTool) tools.push(holeTool);
    }
    shape = applyBatchCut(oc, shape, tools);
    onProgress?.(totalFeatures, Math.max(1, totalFeatures));
  } finally {
    for (const t of tools) t.delete();
  }

  if (tube.zOffset && Math.abs(tube.zOffset) > 1e-9) {
    const trsf = new oc.gp_Trsf_1();
    const vec = new oc.gp_Vec_4(0, 0, tube.zOffset);
    trsf.SetTranslation_1(vec);
    const mover = new oc.BRepBuilderAPI_Transform_2(shape, trsf, true);
    if (mover.IsDone()) {
      const moved = mover.Shape();
      shape.delete();
      shape = moved;
    }
    mover.delete();
    vec.delete();
    trsf.delete();
  }

  return shape;
}

/** Validate a built OCCT B-Rep shape using `BRepCheck_Analyzer`. */
export function validateStepShape(oc: any, shape: any): boolean {
  const analyzer = new oc.BRepCheck_Analyzer(shape, true);
  const ok = Boolean(analyzer.IsValid_2());
  analyzer.delete();
  return ok;
}

/**
 * Build named AP214 STEP solids (millimetre units) using analytical OpenCASCADE
 * B-Rep primitives and XCAF `STEPCAFControl_Writer`.
 */
export function buildDetailedStep(
  oc: any,
  tubes: StepTubeInput[],
  fileName: string,
  onProgress?: (done: number, total: number) => void,
): Uint8Array {
  const built: { name: string; shape: any }[] = [];
  const total = tubes.reduce(
    (sum, t) => sum + t.cuts.length + (t.tip && t.tip.holeDiameter > 0 ? 1 : 0),
    0,
  );
  let done = 0;
  const path = `/tmp/${fileName.replace(/[^a-zA-Z0-9_.-]+/g, '_') || 'cppr_export.step'}`;

  let docTypeStr: any = null;
  let doc: any = null;
  let hDoc: any = null;
  let writer: any = null;
  let stepPath: any = null;

  try {
    for (const tube of tubes) {
      const count = tube.cuts.length + (tube.tip && tube.tip.holeDiameter > 0 ? 1 : 0);
      const shape = buildTubeSolid(oc, tube, (d) => {
        onProgress?.(done + d, Math.max(1, total));
      });
      built.push({ name: tube.name, shape });
      done += count;
      onProgress?.(done, Math.max(1, total));
    }

    docTypeStr = new oc.TCollection_ExtendedString_2('MDTV-XCAF', true);
    doc = new oc.TDocStd_Document(docTypeStr);
    hDoc = new oc.Handle_TDocStd_Document_2(doc);
    const shapeToolHandle = oc.XCAFDoc_DocumentTool.ShapeTool(doc.Main());
    const shapeTool = shapeToolHandle.get();

    for (const item of built) {
      const lbl = shapeTool.AddShape(item.shape, false, true);
      const nameStr = new oc.TCollection_ExtendedString_2(item.name, true);
      oc.TDataStd_Name.Set_1(lbl, nameStr);
      nameStr.delete();
      lbl.delete();
    }
    shapeToolHandle.delete();

    writer = new oc.STEPCAFControl_Writer_1();
    writer.SetNameMode(true);
    stepPath = new oc.TCollection_AsciiString_2(path);
    const ok = writer.Perform_1(hDoc, stepPath);
    if (!ok) {
      throw new Error('OpenCascade STEP export failed.');
    }

    return oc.FS.readFile(path) as Uint8Array;
  } finally {
    try { oc.FS.unlink(path); } catch { /* ignore */ }
    stepPath?.delete?.();
    writer?.delete?.();
    hDoc?.delete?.();
    docTypeStr?.delete?.();
    for (const item of built) item.shape?.delete?.();
  }
}

export function tubeToStepInput(
  name: string,
  tube: { od: number; id: number; totalLength: number; tipExtension?: number; cuts: MeshNotch[] },
  tip?: TipFeatureConfig | StepTip,
  zOffset = 0,
): StepTubeInput {
  let stepTip: StepTip | undefined;
  if (tip) {
    if ('enabled' in tip) {
      const tipZ = tube.totalLength - (tube.tipExtension ?? 0);
      const resolved = resolveTipFeature(tip, { od: tube.od, id: tube.id }, tipZ);
      if (resolved) {
        stepTip = {
          holeDiameter: resolved.holeDiameter,
          holeZ: resolved.zH,
          angleDeg: resolved.angleDeg,
        };
      }
    } else if (tip.holeDiameter > 0) {
      stepTip = tip;
    }
  }
  return {
    name,
    od: tube.od,
    id: tube.id,
    length: tube.totalLength,
    cuts: tube.cuts.map((c) => ({
      z: c.zCenter,
      h: c.h,
      g: c.g,
      cutAngle: c.cutAngle,
      cutType: c.cutType ?? 'radial',
    })),
    tip: stepTip,
    zOffset,
  };
}

export { TAU };
