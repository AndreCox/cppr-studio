# CPPR Studio

A graphical design tool for **multi-section concentric push–pull robots (CPPRs)**.

**Live demo:** [andrecox.github.io/cppr-studio](https://andrecox.github.io/cppr-studio/) Set the tube stock, the material and the shape you want; the solver sizes every notch for maximum stiffness within the material strain limit, checks the design, and generates files for **3D printing** or **laser cutting**.

![CPPR Studio](docs/screenshots/hero.png)

| Shape editor | Cross-section inspector |
| --- | --- |
| ![Shape](docs/screenshots/shape.png) | ![Cross-section](docs/screenshots/cross-section.png) |

| Unrolled laser pattern | Fabrication package |
| --- | --- |
| ![Laser pattern](docs/screenshots/laser-pattern.png) | ![Fabricate](docs/screenshots/fabricate.png) |

| Live STL preview | Tip cross-pin |
| --- | --- |
| ![Live STL preview](docs/screenshots/stl-preview.png) | ![Tip cross-pin](docs/screenshots/tip-cross-pin.png) |

| Cosserat rod preview (WebAssembly) | Compare models |
| --- | --- |
| ![Cosserat rod preview](docs/screenshots/cosserat.png) | ![Compare models](docs/screenshots/compare-models.png) |

| Dark mode | 3D robot view |
| --- | --- |
| ![Dark mode](docs/screenshots/dark-mode.png) | ![3D robot view](docs/screenshots/3d-robot.png) |

| Solid proximal end section | Design report |
| --- | --- |
| ![Solid proximal end section](docs/screenshots/solid-end-section.png) | ![Design report](docs/screenshots/report.png) |

| Tip stiffness | STEP export |
| --- | --- |
| ![Tip stiffness](docs/screenshots/tip-stiffness.png) | ![STEP export](docs/screenshots/step-export.png) |

## Quick start

```bash
npm install
npm run dev          # prints the local URL (default http://localhost:5173)
npm run build        # production build in dist/
npm run preview      # serve the production build
```

Requires Node 18+ (developed on Node 24). The app is a static Vite/React/TypeScript site — deploy `dist/` to any static host. Everything runs locally in the browser; projects autosave to `localStorage` and no data leaves the machine.

## What it does

- **Multi-section robots.** Add nested tube pairs to the left rail, give each one a mounting roll, and inspect the resulting 3D assembly. Each enabled pair contributes insertion, bending and roll (3 nominal DOF).
- **Shape design.** Choose a curvature profile (constant arc, S-curve, tip-first, base-first, retroflex, mid-bend) and a peak bend radius, or switch to custom control handles and drag the target shape directly on the canvas.
- **Notch synthesis.** The paper’s maximum-stiffness algorithm sizes `g_o`, `g_i` and `h` for every notch, matches the inner/outer flexural rigidities and enforces the allowable strain with a safety factor. Depths, spacing and the number of notches are all under your control.
- **Transmission anatomy.** Both tubes of a pair run from the base to the tip; the proximal, un-notched part of each is its transmission. The outer tube’s transmission is the sheath/handle, the inner tube’s is the sliding shaft — they are not extra tubes. The outer and inner patterns are set independently. Pattern both when the pair must flex through a curved channel or a proximal bending section; a free-standing proximal handle can be solid. Distal pairs get a warning if their transmission is solid because it must follow the proximal bend. The inner tube can also have a solid proximal handle extension for hand actuation. Either tube can get a solid proximal end section after the transmission; it is part of the same complete tube and laser pattern, with no separate coupler.
- **Verification.** Strain utilisation per edge, depth caps, Euler buckling, self-contact limit, clearance, achievable curvature envelope, shape fit error, tip error and mass. The exact forward kinematics is solved at the design actuation and swept across a workspace for previews.
- **Hand actuation.** Give each inner tube a solid proximal **handle extension** so it can be gripped and pulled by hand. It is included in the complete inner STL and laser pattern; align the **distal tips** during assembly.
- **Tip cross-pin.** Optionally extend both tube tips with a short straight collar and a diametric cross-hole sized for 1.75 mm filament. The two openings are 180° apart; a pin through the assembled pair locks the tips together. Toggle it off, or customize the tip extension, hole diameter, hole distance from the tip and clocking angle. The extension and holes are included in the printed STLs, the laser patterns and the live viewer (green).
- **Compare models.** A dedicated page overlays the target, analytic, Cosserat planar and on-demand full-3D centrelines for the selected segment, with tip error, normalized RMS, out-of-plane deflection, iterations, time and convergence. It highlights the closest model and updates the analytic/planar curves with the actuation slider. The comparison solves the selected section on its own; the 3D robot view solves the assembled chain. A Paper fD 1.27 toggle applies the paper's printed-prototype centroid calibration.
- **Cosserat preview.** The **Bending model** section in the right rail switches the 3D robot from the fast analytic model to the Rust Cosserat rod solver compiled to WebAssembly. It re-solves the designed notch depths and push/pull, reports convergence/iterations/time, and supports a planar (recommended) or full 3D + gravity mode.
- **Live STL preview.** A dedicated viewer rebuilds the actual printable outer/inner tube meshes as you change settings. Switch Both/Outer/Inner and Complete/Tip-only, orbit/zoom, auto-rotate or fit; handle (purple), solid transmission (grey), flex transmission (blue) and active notches (orange) are color-coded, with the distal tips aligned and the inner exploded above the outer.
- **Fabrication.** Binary STL for each tube in the print orientation (layers along the axis): **tip-only** files for the bending section and **complete-tube** files that include the transmission slots and the inner handle. Also a **tip-only build plate**, a **complete-tube build plate** (all full tubes in one STL), 1:1 unrolled SVG/DXF laser patterns, a printable HTML design report, notch CSV, full design JSON, and a **Download everything (.zip)** package containing all tubes, both plates, both laser files, the report, CSV, JSON and a README.
- **Laser G-code (Preco RT1000).** One AcuNav II program per tube, in the same format as the `rt1000-post` converter: `G07.1A<R>` cylindrical interpolation, Y as arc length on the outer surface, and the `M74 / G4 / L6 / M96 / L5 … M97 / M75` wrapper on every cut. The program comes straight from the design, so no Fusion round-trip is needed. Notches and transmission slots are cut in one piece across the seam, with optional kerf compensation; slots no wider than the kerf become a single pass. Cross-pin holes follow the exact unrolled hole, `u = R·asin(y/R)`, which is stretched around the tube, as a chain of G2 arcs within a set tolerance (0.005 mm by default). Fitting one circle to it, as the converter does, would be off by about 0.015–0.02 mm on 3.5–4 mm tubes. G53 offsets, L-codes, dwell, X origin and an optional 360° parting cut are set in *Fabricate → Laser cutting* and saved in the browser.
- **CAD export.** Export the complete tubes as smooth cylindrical AP214 STEP solids for SolidWorks assembly: one solid per part, millimetre units, with an optional all-parts multibody file. Notches, transmission slots and tip holes are omitted from the smooth assembly model; the STL remains the detailed fabrication geometry.
- **Solid proximal end section.** Add solid length to the outer and/or inner tube after the transmission. It is part of the same complete tube STL/STEP and laser pattern — no separate coupler part.
- **3D robot view.** The actual notched tube meshes — transmission slots and notch cuts included — are bent into the final assembled configuration. Each distal pair's transmission is routed back through the upstream assembled path, so it bends inside the proximal section rather than running straight behind it. Environment-lit PBR materials, soft contact shadows, a solid selected pair with ghosted unselected pairs, plus Iso/Front/Side/Top presets with grid and axes toggles.
- **Light/dark theme.** Follows the system preference on first load, remembers your choice, and themes the UI, 2D shape, patterns, charts and 3D stage.
- **Tip stiffness.** Apply an adjustable world-frame point force at the distal tip and solve the whole Cosserat chain against an unloaded baseline. Read tip displacement, directional stiffness, compliance, force/deflection angle and tip rotation, with planar-2D and full-3D options.
- **Usability.** Live 2D shape canvas with pan/zoom, 3D orbit view, cross-section inspector with neutral axes and strain edges, notch table and charts, examples, undo/redo, project import/export and autosave.

## How to use it

1. Pick the **tube stock and material** in *Tubes & materials* (outer OD/wall, inner OD/wall, material). Keep the radial clearance above your process minimum; the button fits the inner OD to the clearance.
2. Choose a **cut profile**: *chord* for milling or 3D printing, *radial* for 3-axis laser cutting.
3. Set the **target shape**, active length `L`, notch count `n` and β. The peak bend radius is the most intuitive input; the notch curvatures are roughly `1/(1−β)` times higher because only the notched fraction bends.
4. Review the **strain and fit** in the right rail and the bottom panel. Fix errors before exporting; warnings point at depth caps, buckling and EI mismatch.
5. Open **STL preview** to inspect the printable tubes live, then **Fabricate**. Use **Complete tube → Outer/Inner** for the full tubes (transmission + inner handle), **Tip only** for short bending sections, **Complete build plate** for all full tubes in one STL, or **Download everything (.zip)** for every file including both plates and the laser package.

The default project is a two-segment, 3D-printable robot with orthogonal bending planes. The **Examples** menu includes the 4 mm nitinol S-curve geometry from the paper (Table I), a laser-cut arc, and a blank project.

## Model

The tool implements the planar variable-curvature model and the notch design procedure of Oliver-Butler et al. (IEEE T-RO 2022). The transmission-pattern vocabulary follows Dang et al. (ISMR 2024). The optional **Cosserat** preview is the same rod model used in the research backend: it runs over the designed notch depths and push/pull, compiled to WebAssembly and loaded only when selected. The planar reduction is the default (matching these planar notch schedules); full 3D with gravity is available in the 3D robot view. Each tube uses its own material, and the notch length/spacing is averaged over each same-direction run of notches.

For each notch pair, the tube neutral-axis offset γ̄ is obtained from the exact area/centroid/second-moment of the notched annular section (chord or radial cut), computed by integration and tabulated for fast inversion. With `d = γ_i − γ_o`, signed for the local bending direction:

```
κ_o = κ / (1 − γ_o κ),      κ_i = κ / (1 − γ_i κ)
τ d = E_o I_o κ_o + E_i I_i κ_i
q   = Σ d_j h_j κ_o,j
ε   = κ_o (R − γ̄_o)   and   κ_o (x_cut + γ̄_o)
```

The design solves the paper’s optimization: maximize the minimum notch flexural rigidity subject to

```
α_j = d_j / (E_o I_o,j + E_i I_i,j),    α_j ∝ κ_j
E_o I_o,j = E_i I_i,j
max strain ≤ ε_limit / safety factor
```

The benchmark notch (largest curvature) is solved first so its worst edge reaches the allowable strain; every other notch is then solved for the compliance target. The forward kinematics solves the couped `κ_o, τ` system with a damped Newton continuation, including the first-notch lockout when the inner tube is pushed, and builds the shape by integrating constant-curvature arcs and straight rigid sections.

**Validation.** With the published nitinol geometry and a 2 % strain limit, the design closely tracks the paper’s Table I. The solver gives `g_o` = 3.60–3.78 mm (published 3.32–3.72) and `g_i` = 3.06–3.25 mm (published 2.77–3.18). Every row is within 0.3 mm of the published value, with a mean deviation of about 0.13 mm. The shallowest notch sits at the S-curve inflection, as in the prototype. The remaining gap comes from the target curve: the preset approximates the paper’s S-shape rather than reproducing its exact curvature profile. The cross-section model also reproduces the paper’s Fig. 5 neutral-axis trend. The published Table I depths satisfy the EI-equality constraint to within 9 %. These checks are in `tests/section.test.ts` and `tests/design.test.ts`.

## Fabrication notes

- The STL writer lays each tube flat on the bed (axis along +Y, lowest point at z = 0) so slicer layers run along the tube axis, as recommended in the paper.
- Laser patterns are unrolled on the outer surface; the cut outlines are the notch and transmission windows. A radial-notch design is directly 3-axis laser-cuttable. A chord-notch design has flat notch floors and needs 4-axis/milling (the UI flags this).
- A transmission that only runs through one planar upstream section can use **planar notches**: a few pairs of large opposing windows that leave two thin posts on the neutral axis. The tube bends easily in that one plane and stays stiff axially and out of plane, with tens of windows instead of hundreds of slots (faster laser time, no thin burnt ribs). Choosing *Planar notches* aligns the windows with the upstream section's bending plane (its plane in this section's tube frame is −Σ roll mod 180°). The optimizer picks the fewest notch pairs that keep post strain under 90 % of the limit, close only beyond 1.25× the path curvature, fit the clearance, resist post buckling (3× the design tension), meet the bending-stiffness target and keep GJ* above a floor (1 % by default). The pattern is chiral, so check that the laser does not mirror the part before relying on it.
- **Proximal extensions measured from the robot base** (Tubes tab → Proximal Extensions → Measured From). Set "Robot base (z = 0)" and the outer/inner values become the distance from the robot base back to each proximal tube end. Lengthening the transmission, for example to cover the push/pull stroke, then moves its pattern back toward the ends without changing the tube lengths or the mounting holes. Switching the reference converts the values so nothing moves.
- **Mounting Cross-Pin** (Transmission tab) adds a diametric pin hole near the proximal end of the outer, inner or both transmission tubes, for a gearbox or drive coupling. It works like the tip cross-pin but adds no length: the hole sits in the solid tube before the first cut, with separate setbacks for the outer and inner tube, each measured from that tube's own proximal end. It appears in the 3D/STL mesh (watertight), the unrolled pattern (SVG/DXF/G-code) and the STEP export. If it does not fit in the solid end, it is skipped with a warning; lengthen the solid end (tube extension) or move the hole.
- **Notch Corner Radius** (Fabrication) rounds the four corners of every active notch window, where the backbone meets the notch face. That is where bending stress peaks and where a laser dwells in a sharp corner. The G-code cuts each notch as one closed path of lines and arcs (fillet radius minus the kerf compensation), and the 2D, STL and STEP exports show the fillets. 0.2–0.3 mm is enough for laser-cut nitinol and barely changes notch stiffness.
- **Orthogonal oval** (monolithic Cardan / universal-joint shaft) rings each have two opposing rounded (stadium) cutouts that leave two flexure hinges 180° apart. Consecutive rings are rotated by the riffle angle (90° by default), so bending is the same in every direction. Settings reuse the transmission fields: kerf is the cutout height, pitch the ring spacing (solid ring = pitch − kerf), and separation the hinge width. Corner Radius sets the fillet (0 = kerf / 2, a full stadium). Stiffness integrates the hinge section over the rounded profile: fillets shorten the effective hinge, which makes it stiffer but raises its strain. A full stadium on a 5 mm tube roughly halves the hinge's effective length, so check the strain readout. The laser cuts each cutout as one closed line-and-arc path. The 3D mesh and STEP export build each cutout from stacked exact radial sectors (watertight, removed volume within 1 %).
- The transmission section can be given a *discrete asymmetric* golden-angle pattern or a *brickwork* pattern. A discrete row contains `n` short circumferential slots, two α posts and (n−2) β bridges; the solid gap is derived from the required curvature with Eq. (1) of Dang et al., `u_max ≈ 8c/L²` with `L = 2·Lb + g` (two bending segments and one gap). When the transmission runs through an upstream bending section, the auto-optimizer aims for each tube to add about 5 % of that section's bending stiffness. The **complete-tube STL** includes these slots for printing (the mesh uses a 5° angular approximation) and, for the inner tube, the solid handle extension; the **tip-only STL** contains just the bending section. The printed demo makes the proximal pair solid (60 mm handle/sheath) and the distal pair flexible (90 mm, passing through the proximal bend); the active bending sections are the notched tips (85/70 mm). Use the transmission-length "Fit to upstream" control so the shaft is only as long as the reach requires. The Fabricate card's section maps show handle (purple), solid transmission (grey), flex transmission (blue) and active notches (orange). Use the Printable features preset for FDM (0.6 mm kerf, 1.2 mm pitch) or the paper/laser values for hypotube.
- Printed transmission patterns need laser-scale features enlarged: typical FDM needs ≥0.4 mm. The UI reports the smallest transmission feature and warns when it is below that.
- Bond the distal tips of each pair. Deburr every cut edge. Prototype one pair before building the robot.

## Limitations

The analytic design model and the default Cosserat preview are planar and frictionless, and neglect clearance take-up, notch self-contact, external loads, manufacturing tolerances and 3D stress concentrations. The optional full-3D Cosserat mode adds out-of-plane rod deformation and gravity, but not contact or friction. Multi-segment assembly is a kinematic stack of planar sections with a roll angle; it does not model the interaction of a distal pair’s transmission with the proximal lumen. The printed transmission mesh uses a 5° angular approximation of the exact laser pattern, and rows within a discrete bending segment are aligned so the posts stay continuous. These are engineering aids, not substitutes for FEA and physical testing.

## Project structure

```
src/core/
  geometry/section.ts       notched annulus properties, tabulated inverses, section outlines
  geometry/curve.ts         desired-curvature presets, custom splines, arc-length sampling
  model/mechanics.ts        section pair properties, strains, forward kinematics
  design/segment.ts         benchmark solve, notch depth/height synthesis, checks
  design/robot.ts           multi-segment assembly and 3D transforms
  fab/tubeMesh.ts           watertight notched-tube meshing, ASCII/binary STL
  fab/build.ts              per-tube and print-plate assembly
  fab/patterns.ts           unrolled laser patterns, SVG and DXF
  fab/transmission.ts       discrete/brickwork slot geometry shared by laser files and print meshes
  export/report.ts          HTML report, CSV, JSON
  cosserat/solver.ts        WASM rod-solver bridge and design mapping
  cosserat/assembly.ts      rod output → 3D renderer assembly
  cosserat/compare.ts       target/model curve localization and error metrics
src/components/             React UI (2D shape, 3D, compare models, cross-section, pattern, fabricate, …)
src/state/useProject.ts     undo/redo history and localStorage persistence
src/wasm/pkg/               generated wasm-bindgen JS + wasm (committed)
crates/cppr-core/           shared cppr-core submodule (PCC + 3D Cosserat rod solver)
cosserat-wasm/              WASM wrapper crate for cppr-core's 3D Cosserat solver
tests/                      section, mechanics/design, mesh, export tests
```

## Scripts

```
npm run dev        start the Vite dev server
npm run build      typecheck + production build
npm run preview    serve the production build
npm test           Vitest suite (model, validation against the paper, meshes, exports)
npm run wasm:build rebuild the Rust Cosserat solver WASM (Rust + wasm-bindgen-cli required)
```

## References

- K. Oliver-Butler, Z. H. Epps, and D. C. Rucker, “Concentric agonist-antagonist robots for minimally invasive surgeries,” *Proc. SPIE 10135, Medical Imaging 2017: Image-Guided Procedures, Robotic Interventions, and Modeling*, 1013511, 2017. DOI: [10.1117/12.2255549](https://doi.org/10.1117/12.2255549) (Piecewise-Constant Curvature / PCC kinematic model)
- K. Oliver-Butler, J. A. Childs, A. Daniel, and D. C. Rucker, “Concentric Push–Pull Robots: Planar Modeling and Design,” *IEEE Transactions on Robotics* 38(2), pp. 1186–1200, 2022. DOI: [10.1109/TRO.2021.3104249](https://doi.org/10.1109/TRO.2021.3104249) (Planar variable-curvature & notch design model)
- K. T. Dang, S. Qiu, C. Hatch, P. Connor, T. Qin, R. Alterovitz, R. J. Webster III, and D. C. Rucker, “Design of Transmission Tubes for Surgical Concentric Push-Pull Robots,” *ISMR*, 2024. (Transmission tube patterns)
- M. Tummers, F. Boyer, V. Lebastard, A. Offermann, J. Troccaz, B. Rosa, and M. T. Chikhaoui, “Continuum concentric push-pull robots: A Cosserat rod model,” *The International Journal of Robotics Research* 44(2), pp. 216–246, 2025. DOI: [10.1177/02783649241263366](https://doi.org/10.1177/02783649241263366) (3D Cosserat rod solver)

The two reference PDFs are kept locally for development and are not part of the public repository.
