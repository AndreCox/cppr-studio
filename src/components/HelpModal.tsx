import { useState } from 'react';
import { Icon, Modal, Segmented } from './ui';

type HelpTab = 'workflow' | 'model' | 'fabrication' | 'shortcuts';

export function HelpModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<HelpTab>('workflow');

  return (
    <Modal
      title="CPPR Studio Engineering Reference"
      subtitle="Concentric push–pull robot mechanics, solver architecture, and CAD/CAM fabrication pipeline."
      onClose={onClose}
      footer={<button type="button" className="btn primary" onClick={onClose}>Close</button>}
    >
      <div style={{ marginBottom: 14 }}>
        <Segmented
          value={tab}
          onChange={setTab}
          options={[
            { value: 'workflow', label: 'Workflow' },
            { value: 'model', label: 'Mechanics & Cosserat' },
            { value: 'fabrication', label: 'CAD / STEP / Laser' },
            { value: 'shortcuts', label: 'Shortcuts' },
          ]}
        />
      </div>

      {tab === 'workflow' && (
        <div className="help-grid">
          <div>
            <h3>What is a CPPR?</h3>
            <p>
              A CPPR segment pairs two concentric tubes with asymmetric notches cut on opposite sides and tips locked together.
              Pulling or pushing the inner tube relative to the outer sheath creates an internal bending moment proportional to
              the neutral-axis offset <code>d = γ̄_o − γ̄_i</code>. Varying notch depth produces programmable planar curves.
            </p>
            <h3>Workspaces</h3>
            <ul>
              <li><b>Design:</b> Interactive 2D target/waypoint editor, 3D assembly viewport (with Analytic or Cosserat physics HUD), and mid-notch cross-section visualizer.</li>
              <li><b>Analyze:</b> Tip secant stiffness under 2D/3D point loads and cross-model centerline validation (Target vs Analytic vs Cosserat 2D/3D).</li>
              <li><b>Manufacture:</b> Live 3D exploded printable tube inspector, 1:1 unrolled laser patterns, and binary STL / AP214 B-Rep STEP exporters.</li>
            </ul>
          </div>
          <div>
            <h3>Practical Design Rules</h3>
            <ul>
              <li>Keep rigid spacer fraction β near 0.45–0.65. Too low increases Euler buckling risk; too high coarsens spline fit.</li>
              <li>Maintain diametric clearance 0.3–0.6 mm for FDM/SLA polymers or 0.05–0.2 mm for laser-cut metal hypotubes.</li>
              <li>Enable the tip cross-pin collar on the distal-most segment to pin outer and inner tips mechanically with 1.75 mm filament or wire.</li>
              <li>Use independent Outer and Inner materials when pairing stiff metal shafts with compliant outer sheaths, or vice versa.</li>
            </ul>
          </div>
        </div>
      )}

      {tab === 'model' && (
        <div className="help-grid">
          <div>
            <h3>Oliver–Butler Sizing Model</h3>
            <div className="formula">
              γ̄ = neutral-axis offset of notched section<br />
              κ_o = κ / (1 − γ_o κ),  κ_i = κ / (1 − γ_i κ)<br />
              τ d = E_o I_o κ_o + E_i I_i κ_i<br />
              q = Σ d_j h_j κ_o,j<br />
              ε = κ_o (R − γ̄_o)  and  κ_o (x_cut + γ̄_o)
            </div>
            <p style={{ marginTop: 8 }}>
              The inverse design maximizes stiffness subject to the allowable recoverable strain across outer and inner tubes,
              matching <code>E_o I_o,j ≈ E_i I_i,j</code> iteratively before solving exact forward kinematics with analytical Jacobians.
            </p>
          </div>
          <div>
            <h3>Cosserat Rod Solver (WASM)</h3>
            <p>
              Compiled to Rust/WebAssembly, the nonlinear Cosserat rod solver integrates coupled dual-tube kinematics with per-tube
              material properties (<code>E_o</code>, <code>E_i</code>, density) and exact cut geometry (<code>chord</code> or <code>radial</code>).
            </p>
            <p>
              <b>Cosserat 2D</b> isolates the nominal bending plane (fast preview), whereas <b>Cosserat 3D</b> captures multi-segment
              out-of-plane torsion, spatial tip loads, and optional self-weight gravity. Unmodeled effects: wall friction, radial clearance play,
              and physical notch contact.
            </p>
          </div>
        </div>
      )}

      {tab === 'fabrication' && (
        <div className="help-grid">
          <div>
            <h3>Analytical AP214 B-Rep STEP</h3>
            <p>
              STEP export uses OpenCascade (WebAssembly) to generate true analytical B-Rep solids in millimeter units: chord notch boxes,
              radial cylinder sectors, exact transmission slot arcs, and cylindrical cross-pin bores—with zero voxel discretization.
              Multibody <b>All parts STEP</b> aligns all distal tips cleanly.
            </p>
            <h3>Printable STL & Cross-Pin Mesh</h3>
            <p>
              STL tubes use analytical O-grid cross-pin hole topology and exact adaptive transmission cut angles cleanly without coarse angular snapping.
            </p>
          </div>
          <div>
            <h3>1:1 Laser Patterns (SVG / DXF)</h3>
            <p>
              Exports true unwrapped circumference strips starting after proximal solid extensions. Circular cross-pin bores are mapped
              as exact cylinder-cylinder intersection curves wrapped across the tube seam cleanly into AC1015 <code>LWPOLYLINE</code> entities.
              Use <b>Radial</b> cuts for 3-axis rotary laser cutters.
            </p>
          </div>
        </div>
      )}

      {tab === 'shortcuts' && (
        <div>
          <h3>Keyboard & Canvas Controls</h3>
          <ul>
            <li><span className="kbd">Ctrl/⌘</span> + <span className="kbd">Z</span> — Undo design edit or waypoint drag</li>
            <li><span className="kbd">Ctrl/⌘</span> + <span className="kbd">Shift</span> + <span className="kbd">Z</span> — Redo</li>
            <li><span className="kbd">?</span> — Toggle this Engineering Reference dialog</li>
            <li><span className="kbd">Esc</span> — Close open modals or revert inline number entry</li>
            <li><b>2D Shape canvas:</b> Drag empty space to pan · Scroll to zoom toward cursor · Double-click canvas to fit view · Drag blue waypoint handles when in Custom Waypoints mode.</li>
            <li><b>3D Viewports:</b> Left-drag to orbit · Right-drag to pan · Scroll to zoom.</li>
          </ul>
        </div>
      )}

      <div className="callout info" style={{ marginTop: 12 }}>
        <div className="flex gap6">
          <Icon name="info" className="sm" />
          Load an example via <b>File → Load Example…</b> and drag the <b>Stroke</b> bar in Design to inspect bending, strain, and 3D actuation.
        </div>
      </div>
    </Modal>
  );
}
