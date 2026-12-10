import { useState } from 'react';
import type { Material, Project } from '../core/types';
import { cloneMaterials } from '../core/materials';
import { Button, Icon, IconButton, Modal, NumberField } from './ui';

interface Props {
  project: Project;
  onUpdateProject: (fn: (p: Project) => Project, recordHistory?: boolean) => void;
  onClose: () => void;
}

export function MaterialsModal({ project, onUpdateProject, onClose }: Props) {
  const [selectedId, setSelectedId] = useState<string>(project.materials[0]?.id ?? '');
  const active = project.materials.find((m) => m.id === selectedId) ?? project.materials[0];

  const updateMat = (id: string, patch: Partial<Material>) => {
    onUpdateProject((p) => ({
      ...p,
      materials: p.materials.map((m) => (m.id === id ? { ...m, ...patch } : m)),
    }));
  };

  const addMaterial = () => {
    const id = `custom-${Date.now().toString(36)}`;
    const next: Material = {
      id,
      name: `Custom Material ${project.materials.length + 1}`,
      E: 10000,
      nu: 0.33,
      strainLimit: 0.04,
      density: 1.2,
      color: '#64748b',
    };
    onUpdateProject((p) => ({
      ...p,
      materials: [...p.materials, next],
    }));
    setSelectedId(id);
  };

  const deleteMaterial = (id: string) => {
    if (project.materials.length <= 1) return;
    const fallback = project.materials.find((m) => m.id !== id)!;
    onUpdateProject((p) => ({
      ...p,
      materials: p.materials.filter((m) => m.id !== id),
      segments: p.segments.map((s) => ({
        ...s,
        outerTube: s.outerTube.materialId === id ? { ...s.outerTube, materialId: fallback.id } : s.outerTube,
        innerTube: s.innerTube.materialId === id ? { ...s.innerTube, materialId: fallback.id } : s.innerTube,
      })),
    }));
    setSelectedId(fallback.id);
  };

  const resetDefaults = () => {
    const defaults = cloneMaterials();
    const defaultIds = new Set(defaults.map((m) => m.id));
    onUpdateProject((p) => ({
      ...p,
      materials: [
        ...defaults,
        ...p.materials.filter((m) => !defaultIds.has(m.id)),
      ],
    }));
  };

  const usageCount = active
    ? project.segments.filter(
        (s) => s.outerTube.materialId === active.id || s.innerTube.materialId === active.id,
      ).length
    : 0;

  return (
    <Modal
      title="Material Library"
      subtitle="Elastic modulus, recoverable strain limit, and density used for mechanics, buckling, and Cosserat dynamics."
      onClose={onClose}
      footer={(
        <div className="flex gap8" style={{ width: '100%', justifyContent: 'space-between' }}>
          <Button size="sm" variant="ghost" icon="rotate" onClick={resetDefaults}>
            Restore Built-ins
          </Button>
          <Button size="sm" variant="primary" onClick={onClose}>
            Done
          </Button>
        </div>
      )}
    >
      <div className="mat-grid">
        <div className="mat-list">
          {project.materials.map((m) => {
            const used = project.segments.some(
              (s) => s.outerTube.materialId === m.id || s.innerTube.materialId === m.id,
            );
            return (
              <button
                key={m.id}
                type="button"
                className={`mat-item ${active?.id === m.id ? 'on' : ''}`}
                onClick={() => setSelectedId(m.id)}
              >
                <div className="mat-item-name">{m.name}</div>
                <div className="mat-item-meta mono">
                  {(m.E / 1000).toFixed(2)} GPa · {(m.strainLimit * 100).toFixed(1)}%
                  {used && <span className="mat-used"> · in use</span>}
                </div>
              </button>
            );
          })}
          <button type="button" className="add-seg" onClick={addMaterial} style={{ marginTop: 4 }}>
            <Icon name="plus" className="sm" /> New material
          </button>
        </div>

        {active && (
          <div className="mat-editor">
            <div className="flex" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
              <div>
                <div style={{ fontWeight: 650, fontSize: 13 }}>{active.name}</div>
                <div className="tiny faint">
                  {usageCount > 0 ? `Assigned to ${usageCount} segment${usageCount > 1 ? 's' : ''}` : 'Not assigned to any segment'}
                </div>
              </div>
              {project.materials.length > 1 && (
                <IconButton
                  icon="trash"
                  label="Delete material"
                  variant="danger"
                  size="sm"
                  onClick={() => deleteMaterial(active.id)}
                />
              )}
            </div>

            <div className="field">
              <div className="field-label"><label htmlFor="mat-name">Material Name</label></div>
              <input
                id="mat-name"
                className="input"
                value={active.name}
                onChange={(e) => updateMat(active.id, { name: e.target.value })}
              />
            </div>

            <div className="row2">
              <NumberField
                label="Elastic Modulus E"
                value={active.E / 1000}
                unit="GPa"
                min={0.05}
                max={400}
                step={0.1}
                precision={2}
                tooltip="Young's modulus in bending (1 GPa = 1000 MPa)."
                onChange={(v) => updateMat(active.id, { E: v * 1000 })}
              />
              <NumberField
                label="Recoverable Strain Limit"
                value={active.strainLimit * 100}
                unit="%"
                min={0.1}
                max={20}
                step={0.1}
                precision={2}
                tooltip="Allowable peak tensile/compressive strain before safety factor."
                onChange={(v) => updateMat(active.id, { strainLimit: v / 100 })}
              />
            </div>

            <div className="row2">
              <NumberField
                label="Mass Density ρ"
                value={active.density}
                unit="g/cm³"
                min={0.2}
                max={20}
                step={0.05}
                precision={2}
                tooltip="Used for Cosserat self-weight gravity simulation (Nitinol ≈ 6.45, Nylon 12 ≈ 1.01)."
                onChange={(v) => updateMat(active.id, { density: v })}
              />
              <NumberField
                label="Poisson Ratio ν"
                value={active.nu}
                min={0.05}
                max={0.49}
                step={0.01}
                precision={2}
                tooltip="Used to compute torsional rigidity G = E / (2(1+ν))."
                onChange={(v) => updateMat(active.id, { nu: v })}
              />
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
