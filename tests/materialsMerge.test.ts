import { describe, expect, it } from 'vitest';
import { newProject } from '../src/core/defaults';
import { normalizeProject } from '../src/state/useProject';

describe('loading saved materials', () => {
  it('keeps edited materials and adds presets the file predates', () => {
    const p = JSON.parse(JSON.stringify(newProject()));
    p.materials = p.materials.filter((m: { id: string }) => m.id !== 'resin_anycubic_white');
    const pla = p.materials.find((m: { id: string }) => m.id === 'pla');
    pla.E = 1234;
    const loaded = normalizeProject(p)!;
    expect(loaded.materials.find((m) => m.id === 'pla')!.E).toBe(1234);
    const resin = loaded.materials.find((m) => m.id === 'resin_anycubic_white')!;
    expect(resin.E).toBe(1300);
    expect(resin.strainLimit).toBe(0.015);
    expect(new Set(loaded.materials.map((m) => m.id)).size).toBe(loaded.materials.length);
  });
});
