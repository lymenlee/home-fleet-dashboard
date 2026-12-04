import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { FURN_ASSETS } from './furniture';
import { NEON_FONT_B64 } from './neonFont';
import { BLENDER_ASSETS, parseGlb } from './blenderAssets';
import { bindTwinStates } from './stateBind'; // v52.0 live-house data layer (/api/all → state channels)

/*
 * /twin — L3 3D digital twin · room (object #0). Spec: REQUIREMENTS §4.3 (objects first, 10-29).
 *
 * Raw three.js in a React component (R3F deliberately deferred: lighter deps, lower Ch56 transpile risk;
 * the R3F path stays available for later; §4.3 division of labor: object iteration is done directly by the coding agent).
 * three pinned to 0.158.0: keeps the WebGL1 renderer; TV measured with WebGL1/2 both usable (Mali-G51,
 * /webgl-test.html 44fps) → gate passed; when a device has WebGL2, three upgrades to it automatically.
 *
 * Visual target (the project owner 10-29: everything is grounded in the Gemini-generated image notes/l3-final-render-v3.jpg).
 *
 * Room v5 (the original five follow-up fixes, 10-29 evening):
 *   1) walls one more step lighter (#8ea3ab→#b3c6cd); 2) overall lighting softer (lower contrast: key/back
 *      weakened, ambient brightened, light pools larger and more diffuse, VSM radius enlarged, contact shadow 0.4→0.35);
 *   3) wall height lowered 20% (clear height 8.46→6.77); 4) floor planks staggered (vertical joints offset by half
 *      across odd/even rows); 5) **TV flicker fix**: Mali-G51 drops the WebGL context under heavy load → canvas
 *      goes black, room "disappears every so often". Added webglcontextlost/restored handling + try/catch around the
 *      render loop (shadows auto-off after 3 consecutive failed frames to keep the picture) + diag counters (__twin.diag).
 * Room v6 (TV flick sequel, 10-29 night: photos proved DOM alive / WebGL dead — driver drops the context and never restores it):
 *   TV low-load profile (UA detects SMART-TV/Tizen): no MSAA, shadow 512, VSM→PCF (drops the blur pass), 24fps;
 *   death watchdog: 8s with no successful frame / 50 consecutive error frames → auto reload (localStorage capped at 3 reloads per 10min, notice when exceeded).
 *
 * Coordinate contract (reused by all later objects):
 *   room W(x)=8 · D(z)=8; far corner at (-4, 0, -4).
 *   back wall = z=-4 plane (right side of frame, window to hang later); left wall = x=-4 plane (left side of frame, whiteboard to hang later).
 *   platform 9×9×0.4 (top face y=0); floor 8×8×0.14 (top face y=0.14); wall top y≈6.91 (cube height lowered 20%).
 *   camera orthographic isometric along (1,1,1) (true isometric ≈35.3° depression). Back light shines from behind toward the lens.
 */
const ROOM_W = 8;
const ROOM_D = 8; // "diorama pure cube": the original image's floor is square, room 8×8
const CUBE = 9; // diorama edge length: platform width
const T_BASE = 0.4; // platform thickness (thin tray)
const T_FLOOR = 0.14; // floor thickness
const T_WALL = T_BASE / 2; // 0.2 (wall thickness = half of the platform)
const H_WALL = (CUBE - T_BASE - T_FLOOR) * 0.88; // v14 (walls 10% taller again): 6.77→7.45 (wall top y≈7.59, still within the 9-wide platform)
const WALL_CY = T_FLOOR + H_WALL / 2; // wall center y
const FPS_CAP = 30; // desktop iteration 30; TV Mali-G51 measured 44fps

/* Long-plank wood floor texture (procedural CanvasTexture, deterministic, Ch56-safe):
 * 10 planks laid horizontally, each with slightly different brightness + horizontal joints + vertical plank-end joints offset by half across odd/even rows (staggered bond pattern). */
function makePlankTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 256;
  const g = c.getContext('2d')!;
  const N = 10;
  const ph = 256 / N;
  for (let i = 0; i < N; i++) {
    // v9: inter-plank brightness jitter flattened (was ±8% → ±2%). Row i=9 was originally ~13% darker than
    // the brightest row; that "darker" strip at the front edge is partly lighting and partly this texture layer's brightness difference ("not entirely a lighting cause")
    const v = 0.99 + (((i * 53) % 17) / 17) * 0.02;
    const r = Math.round(216 * v);
    const gr = Math.round(186 * v);
    const b = Math.round(142 * v);
    g.fillStyle = 'rgb(' + r + ',' + gr + ',' + b + ')';
    g.fillRect(0, i * ph, 256, ph);
    // horizontal plank joints
    g.fillStyle = 'rgba(88,62,38,0.5)';
    g.fillRect(0, i * ph, 256, Math.max(1.5, ph * 0.07));
    // Vertical plank-end joints (v7): one per row, offset by half across odd/even rows (standard running bond).
    // The v6 version had multiple random joints, some landing near the edges → ragged plank heads on the left (the project owner); now fixed to the left/right third zones, ≥2m from both sides
    const jx = (i % 2 === 0) ? 64 + ((i * 53) % 40) : 152 + ((i * 53) % 48);
    g.fillStyle = 'rgba(88,62,38,0.45)';
    g.fillRect(jx, i * ph, 2, ph);
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  // Color space: the canvas draws sRGB display colors, so it must be marked SRGBColorSpace for the GPU to decode correctly.
  // Otherwise (default linear) the warm wood color is treated as linear light → renders gray and cold (v12 measured floor R-B only 13).
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function TwinPage() {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [demo, setDemo] = useState(false);
  // v54.6j environment self-check corner badge (top-right): prints "this device's actual rendering environment" directly on screen —
  //   version + viewport + devicePixelRatio + WebGL canvas physical pixels. Readable straight from TV photos,
  //   so investigating "TV eats thin lines / suspected old build" no longer relies on guessing (previously the TV's right edge was repeatedly cropped while local frames were complete, making it impossible to tell which build/resolution the TV actually ran).
  const [vp, setVp] = useState('');
  useEffect(() => {
    const update = () => {
      const t = (window as unknown as { __twin?: { renderer?: { domElement?: HTMLCanvasElement } } }).__twin;
      const cv = t?.renderer?.domElement;
      setVp(`${window.innerWidth}×${window.innerHeight} @${(Math.round(window.devicePixelRatio * 100) / 100)}dpr` + (cv ? ` · Canvas ${cv.width}×${cv.height}` : ''));
    };
    const t0 = window.setTimeout(update, 1200); // read canvas size only after WebGL init finishes
    const t1 = window.setInterval(update, 4000); // low-frequency refresh (DOM updates, zero render cost)
    window.addEventListener('resize', update);
    return () => { window.clearTimeout(t0); window.clearInterval(t1); window.removeEventListener('resize', update); };
  }, []);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;

    // ---- TV profile (the project owner 10-29: TV flick — photos proved DOM alive / WebGL dead, driver drops the context and doesn't restore it) ----
    // Samsung Tizen TV (Mali-G51): reduce GPU load to prevent context loss: no MSAA, shadow 512, PCF (no VSM blur pass), 24fps
    const isTV = /SMART-TV|Tizen/i.test(window.navigator.userAgent);
    // v54.6k debug params: ?pr=N forces oversampling (testing the hypothesis that the 4K panel upscales 1080 content), ?hue=N freezes the neon hue (controlled experiment: whether the cut is hue-related)
    const dbgUrl = new URLSearchParams(window.location.search);
    const dbgPr = parseFloat(dbgUrl.get('pr') || '');
    const dbgHue = parseFloat(dbgUrl.get('hue') || '');
    const dbgKraken = parseFloat(dbgUrl.get('kr') || ''); // v55.7: ?kr=N freezes the Kraken cycle phase (controlled screenshots, same precedent as ?hue=)
    const dbgDn = parseFloat(dbgUrl.get('dn') || ''); // v55.7c: ?dn=N freezes the day-night cycle phase (controlled screenshots; a long virtual-time-budget fast-forward of 40s+ pushes headless swiftshader into WebGL context loss — an 8s budget is the safe one, measured 11-06)
    const stillV = parseFloat(dbgUrl.get('still') || ''); // v55.8 R4 #22: ?still=<t seconds> pins all ambient slow animations to the given phase (fully deterministic controlled screenshots; measured bit-level identical). T19 found the seam modulated by the house's bobbing phase — the frozen still=1 8s phase happened to be a disease-free phase, so varying the value can sweep multiple phases (still=8/15/22)
    const dbgStill = Number.isFinite(stillV);
    // ---- Phone profile (v52.3, 11-02: Pixel 10 Pro Fold / PowerVR D-Series "flashes one frame then dies" = GL_CONTEXT_LOST, confirmed via chrome://gpu) ----
    // Same TV playbook, one notch lower: no MSAA (the biggest VRAM killer), DPR cap 1.5 (foldable 2.75 → frame-buffer area cut by ~40%), shadow 512, PCF
    const isMobile = !isTV && /Android|iPhone|iPad|iPod|Mobi/i.test(window.navigator.userAgent);
    const lowGpu = isTV || isMobile;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: !lowGpu, alpha: true, powerPreference: 'high-performance' });
    } catch (e) {
      mount.textContent = 'WebGL is unavailable on this browser. See /webgl-test.html for diagnostics.';
      return;
    }
    renderer.setPixelRatio(Number.isFinite(dbgPr) ? Math.min(Math.max(dbgPr, 1), 3) : Math.min(window.devicePixelRatio || 1, lowGpu ? 1.5 : 2)); // v54.6k: ?pr=N override (testing the TV 1080→4K panel upscale hypothesis)
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = lowGpu ? THREE.PCFShadowMap : THREE.VSMShadowMap; // TV/phone: PCF saves VRAM / no blur pass; desktop: VSM soft blur
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.style.display = 'block';
    mount.appendChild(renderer.domElement);

    const scene = new THREE.Scene();

    // ---- Orthographic isometric camera (true isometric: direction (1,1,1), 35.3° depression) ----
    // After walls lowered 20%: scene height -0.4~6.91 (7.3) → frustum 15→12.5 keeps the same fullness; midpoint raised to y=3.25.
    const frustumH = 12.5;
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -100, 200);
    const center = new THREE.Vector3(0.3, 3.25, 0);
    const camDir = new THREE.Vector3(1, 1, 1).normalize();
    camera.position.copy(center).addScaledVector(camDir, 40);
    camera.lookAt(center);

    const resize = () => {
      const w = mount.clientWidth || 1;
      const h = mount.clientHeight || 1;
      renderer.setSize(w, h);
      const aspect = w / h;
      // v52.3 phone portrait (aspect<1): a fixed vertical frustum narrows horizontal coverage (393×860 → only 5.7 world units, whiteboard cropped)
      // → portrait scales the vertical frustum by "width fit" (fh=frustumH/aspect) so the whole room fits; landscape/desktop/TV behavior unchanged
      const fh = aspect >= 1 ? frustumH : frustumH / aspect;
      camera.left = (-fh * aspect) / 2;
      camera.right = (fh * aspect) / 2;
      camera.top = fh / 2;
      camera.bottom = (-fh) / 2;
      camera.updateProjectionMatrix();
    };
    resize();
    window.addEventListener('resize', resize);

    // ---- Lighting rig (v5: overall softer — lower contrast, more ambient, light pools more diffuse) ----
    /* v55.8 T01 flat daytime walls: left/right wall brightness ratio ≈1.0, no sense of direction.
     * Chose: ① key direction (6,12,7)→(1,10,12): left-wall normal +x, right-wall (back-wall) normal +z; with the old direction N·L is 0.40 vs 0.47, nearly equal,
     *   and hemi/wall emissive contribute identically to both vertical walls → boosting key alone caps the ratio below 1.15; the light must tilt toward +z;
     *   ② day-end hemi 2.2→1.35 / key 1.15→1.75 (direct:ambient ratio spread out, mean of both walls stays at baseline ≈73 L*);
     *   ③ hemi ground color 0x5b6c82→0xd8c4a0 (warm floor-wood reflection), night end interpolates back to the original 0x5b6c82.
     * Rejected: intensity-only changes without rotating the direction (measured ratio stuck at 1.01–1.12); changing wall emissive (out of bounds).
     * Assumptions: house does not rotate (fixed 0° since v51.26), camera isometric (1,1,1). Invalidated if: camera azimuth/wall orientation changes, or the day-night interpolation block rewrites the endpoints.
     * Cost: the key projection now points back-left (furniture shadows fall more onto the back wall). Measured ang0 dn=8: left 67.0 / right 78.7 L*, ratio 1.175; across the seam (770|800,200) ΔL* 11.3; night phase both walls vs baseline ≤0.7 L*.
     */
    const hemi = new THREE.HemisphereLight(0xcfe0ff, 0xd8c4a0, 1.35); // constructed value = day end (overwritten by per-frame interpolation)
    scene.add(hemi);
    const hemiColD = new THREE.Color(0xcfe0ff); // v54.0 day hemisphere color (hemi.color day↔night lerp endpoints, avoids per-frame new)
    /* Night phase picks 0x3a5684 so the upper wall is dominated by cool sky light (v55.8 T04 olive-green fix); reuses the pre-built Color interpolation. */
    const hemiColN = new THREE.Color(0x3a5684); // night hemisphere color (cold blue, T04)
    const hemiGndD = new THREE.Color(0xd8c4a0); // v55.8 T01 day ground color (warm floor-wood reflection)
    const hemiGndN = new THREE.Color(0x5b6c82); // night ground color = original value (night phase unaffected by T01)
    // ---- House group (v10: rotates back and forth around the vertical center axis + scaled down 10% to fit screen; v51.26: ambient rotation removed, house fixed at 0°) ----
    // Platform/floor/both walls/three indoor lights go into house (lights rotate with the room); ambient/key/back lights and the contact-shadow plane stay in world.
    // Rotation (the project owner): from the current position, clockwise 90° → back → counterclockwise 90° → back, back and forth at uniform speed (each 90° takes 10s, period 40s).
    // Clockwise on screen = negative rotation about Y (right-handed system: CCW from above is positive, so the first segment takes a negative angle).
    const house = new THREE.Group();
    house.scale.setScalar(0.81); // v54.4: 0.9→0.81 (house 10% smaller again)
    scene.add(house);
    const key = new THREE.DirectionalLight(0xe8f0ff, 1.75); // v55.8 T01: constructed value = day end (overwritten by per-frame interpolation)
    key.position.set(1, 10, 12); // v55.8 T01: (6,12,7)→ tilted toward +z, the right wall (back wall) receives noticeably more light than the left wall; see the block comment above
    key.castShadow = true;
    key.shadow.mapSize.set(lowGpu ? 512 : 1024, lowGpu ? 512 : 1024);
    key.shadow.radius = lowGpu ? 4 : 12; // PCF uses radius (VSM desktop profile 12 is softer)
    /* Tighten the main light's frustum to raise utilization of the existing shadow map while keeping the TV 512 + PCF GPU budget.
     * Recomputed in v55.8 RT-2; assumptions: light at (1,10,12), scale 0.81, fixed orientation, key.target defaults to origin.
     * Verified against the three.js shadow camera (up=+Y, depth=-camera.z): floor (±3.24,0,±3.24),
     * wall top y=6.15, with the exposed envelope extended to x/z=±3.40: light-space |x|max=3.670611,
     * y=-2.345067..7.076319, depth=8.899551..18.476311; furniture tops and both desk legs' envelopes are all inside.
     * x symmetric; top/bottom rounded outward from the extremes ×1.1; near=2≤8.899551×0.9, far≥18.476311×1.1.
     * Must be recomputed if the room transform or light position changes.
     */
    key.shadow.camera.left = -4.04;
    key.shadow.camera.right = 4.04;
    key.shadow.camera.top = 7.79;
    key.shadow.camera.bottom = -2.58;
    key.shadow.camera.near = 2;
    key.shadow.camera.far = 20.33;
    key.shadow.camera.updateProjectionMatrix();
    scene.add(key);
    // Warm-yellow desk-lamp patch (lamp object not yet built, placeholder). v10: floor light pool ×2 (distance enlarged again + intensity raised)
    // v12: floor light pool area ×2 again + brightness +50% (corner pool lampBack synced)
    /* Both warm lamps use a 3.5m cutoff with squared decay: desktop/bedside sit about 1.5–2.5m from the lamp,
     * leaving ~1m of light-pool transition; rejected >80m warm light covering the whole wall. Assumes scene units are meters;
     * must recompute if a lamp or furniture moves beyond this radius. Keeps the existing day-off/night-on intensities.
     * v55.8 RT-3: cutoff 3.5→6m (under squared decay the pool center stays unchanged, the outer ring carries a bit more warm light into the room-center floor). */
    const lampBack = new THREE.PointLight(0xffb35c, 2.8, 6, 2);
    lampBack.position.set(-2.4, 1.2, -2.8); // back-left corner desk (beside the bookcase)
    house.add(lampBack);
    const lampFront = new THREE.PointLight(0xffc07a, 2.2, 6, 2);
    lampFront.position.set(1.4, 1.1, 2.2); // foreground desk (moved forward to cover the front edge)
    house.add(lampFront);
    // Cool-blue window fill light (right wall = back wall, window position placeholder). v10f: lamp close to the wall (0.8m) + physical decay → pool only ~1/4 of the wall.
    // Switched to a long-throw approach: lamp moved to room center (4.5m from the wall), half-angle 57° puts the whole wall in the cone, penumbra 0.9 soft edge,
    // inverse-square gentle decay → pool covers most of the wall, bright core toward lower-right (window position), corners fade back into wall color
    // v12: right-wall pool one more notch darker 15→10
    const winFill = new THREE.SpotLight(0xcfe9ff, 12.0, 15, 0.887, 0.9, 1.0); // v55.5 (spot +50% again → radius 4.5→6.75m, angle 0.686→0.887=tan×1.5; note the spot now exceeds room scale (room 5×4.6m), spilling to wall/desk edges); v55.4 (the daytime top light (window light) spot on the bed was strikingly white → intensity −50% 24→12, spot ×1.5 angle 0.5→0.686=tan×1.5, ground spot radius 3.0→4.5m); v54.0: angle 1.0→0.5 (window light narrowed into a band); v51.7: 5→2.5 (light coming in through the window still too strong, cut 50% again); v46.1: 10→5 (halved the window light)
    winFill.position.set(0.9, 4.3, 1.2); // v55.6 (spot lands dead-center of the room, not on the bed → light moved 1.2m in front of the bed, straight above empty floor, cone axis vertical; bright core = directly under the light → (0.9,1.2) open floor in front of the bed; original position was the window opening (0.9,4.3,−3.9)= above-and-behind the bed, core always glued to the bed); v54.0: light moved into the window opening (old (2.2,2.0,0.8) pool landed on the wall right of the window)
    winFill.target.position.set(0.9, 0, 1.2); // v55.6: vertical axis straight down → light pool symmetric (old (0.9,0,−0.2) lit diagonally into the room's center-front)
    house.add(winFill);
    house.add(winFill.target);
    // **Back light** (shines from behind toward the lens → bright rim + soft shadows toward the viewer; x≈0 straight behind, wedge shadow facing the viewer)
    const back = new THREE.DirectionalLight(0xcfe2ff, 0.8); // 1.0→0.8: softer
    back.position.set(-0.5, 4.5, -8);
    back.target.position.set(0.3, 0.5, 3);
    back.castShadow = true;
    back.shadow.mapSize.set(lowGpu ? 512 : 1024, lowGpu ? 512 : 1024);
    back.shadow.radius = lowGpu ? 6 : 18; // desktop 18 strong softening
    back.shadow.camera.left = -22;
    back.shadow.camera.right = 22;
    back.shadow.camera.top = 22;
    back.shadow.camera.bottom = -22;
    back.shadow.camera.near = 1;
    back.shadow.camera.far = 60;
    back.shadow.bias = -0.0003;
    scene.add(back);
    scene.add(back.target);
    /* v55.8 RT-3 night-phase cool-moon fill: after T04 cool-blue-ing, the night phase became overall too dark (wall L*37→11); add one
     * non-shadowing cool-blue directional light from upper front-right, steeper (biased toward the floor, less onto the left wall), lifting both the left wall and the floor; intensity only rides dnN (day=0, T01 day-phase results untouched). */
    const moonFill = new THREE.DirectionalLight(0x8fb0e0, 0);
    moonFill.position.set(3, 10, 2);
    moonFill.target.position.set(0, 0, 0);
    scene.add(moonFill);
    scene.add(moonFill.target);

    // ---- Room shell (object #0) ----
    // v10e: emissive 0.55→0.35 (walls a bit deeper + make light-pool contrast readable — the wall base was too bright, any spot was diluted).
    // Overall brightness compensated by hemi 1.35. albedo/emissive keep the saturated pale-blue direction that suppresses R and lifts B
    // v26: walls one notch more vivid (currently basically white with only a hint of blue; want sky-like pale blue with a touch of green, per the original image).
    // Target-image clean wall region measured: left wall (141,178,213)/upper (98,165,223) — sky blue with B>G>R. v25 render measured (195,208,222), too white
    const matWall = new THREE.MeshStandardMaterial({ color: 0x98d5de, roughness: 0.95, emissive: 0x6aa6c2, emissiveIntensity: 0.45 }); // v27: nudged toward green one more notch (G↑B↓)
    // Long-plank wood floor (staggered): top face = plank texture; four vertical side faces = plain wood color (v7: the front-edge side used to squash the whole texture
    // into a dark strip = one reason "the strip closest to the screen looks black"). Box six-material group order [+x,-x,+y,-y,+z,-z]
    const matFloorTop = new THREE.MeshStandardMaterial({ color: 0xffffff, map: makePlankTexture(), roughness: 0.9 });
    const matFloorSide = new THREE.MeshStandardMaterial({ color: 0xc9a878, roughness: 0.9 }); // solid-wood color sides
    const matPlatform = new THREE.MeshStandardMaterial({ color: 0xe9e2d4, roughness: 0.9 }); // cream-colored platform

    // Platform = thin square slab (9×9×0.4, top face y=0)
    const platform = new THREE.Mesh(new THREE.BoxGeometry(CUBE, T_BASE, CUBE), matPlatform);
    platform.position.y = -T_BASE / 2;
    platform.receiveShadow = true;
    platform.castShadow = true; // meshes default castShadow=false — without it the shadow map is empty
    house.add(platform);

    const floor = new THREE.Mesh(
      new THREE.BoxGeometry(ROOM_W, T_FLOOR, ROOM_D),
      [matFloorSide, matFloorSide, matFloorTop, matFloorSide, matFloorSide, matFloorSide]
    );
    floor.position.y = T_FLOOR / 2;
    floor.receiveShadow = true;
    floor.castShadow = true;
    house.add(floor);

    // Walls: inner surface flush with the room edge, extending outward by T_WALL; top reaches WALL_TOP (cube height lowered 20%)
    const backWall = new THREE.Mesh(new THREE.BoxGeometry(ROOM_W, H_WALL, T_WALL), matWall);
    backWall.name = 'wall-back'; // v31.2: named so solo close-up scripts can hide it (used for multi-camera reads)
    backWall.position.set(0, WALL_CY, -ROOM_D / 2 - T_WALL / 2);
    backWall.receiveShadow = true;
    backWall.castShadow = true;
    house.add(backWall);

    const leftWall = new THREE.Mesh(new THREE.BoxGeometry(T_WALL, H_WALL, ROOM_D), matWall);
    leftWall.name = 'wall-left';
    leftWall.position.set(-ROOM_W / 2 - T_WALL / 2, WALL_CY, 0);
    leftWall.receiveShadow = true;
    leftWall.castShadow = true;
    // v13: corner post (the junction of left/right walls is empty) — the two wall end faces meet only along a line at (-4,-4),
    // leaving the 0.2×0.2 corner area hollow, so rotation exposes a wedge-shaped gap to the background. Same thickness/height as the walls, add a corner post to seal it
    const cornerPost = new THREE.Mesh(new THREE.BoxGeometry(T_WALL, H_WALL, T_WALL), matWall);
    cornerPost.position.set(-ROOM_W / 2 - T_WALL / 2, WALL_CY, -ROOM_D / 2 - T_WALL / 2);
    cornerPost.receiveShadow = true;
    cornerPost.castShadow = true;
    house.add(leftWall);
    house.add(cornerPost); // v13: corner post rotates with house
    // v15: window on the right wall (= back wall z=-4 inner face) (positioned per the reference image). v16: whole window moved left 2.5→0.9 (toward wall center)
    // v17: window width +15% (2.1→2.42)
    const WIN_W = 2.42, WIN_H = 2.87, WIN_CX = 0.9, WIN_CY = 4.6, WIN_Z = -4.0;
    const win = new THREE.Group();
    const matWinWood = new THREE.MeshStandardMaterial({ color: 0xc9a878, roughness: 0.9 });
    // v16: glass gets a touch of green + translucent frosted (roughness 1 + opacity 0.55 + emissive keeps a see-through feel)
    // v53.8 (the project owner 11-03 sea-of-clouds prototype): lower the fog once there's a real scene outside — op 0.55→0.3, emissive 0.75→0.35
    // (original values v51.18/v21 were tuned for a blank white sky; keep the blue hue, lower only intensity; rollback = restore the two values)
    const matGlass = new THREE.MeshStandardMaterial({
      color: 0xb0d8f0, roughness: 1.0, metalness: 0, // v51.18 (window glass more blue) 0xb8e0d0 green tone → 0xb0d8f0 blue tone
      emissive: 0x7fb4d8, emissiveIntensity: 0.35, // v53.8 0.75→0.35 (drop the milky fog); v54.0 day-night cycle lerps per frame (0.35→0.03, window goes dark)
      transparent: true, opacity: 0.3, // v53.8 0.55→0.3 (outer scene see-through); v54.0 per-frame lerp (0.3→0.45, night's dark glass reads more solid)
    });
    const glass = new THREE.Mesh(new THREE.PlaneGeometry(WIN_W, WIN_H), matGlass);
    glass.position.set(WIN_CX, WIN_CY, WIN_Z + 0.01);
    win.add(glass);
    // v21: sky panel outside the window (light shines in through the window) — the "sky" beyond the glass. MeshBasicMaterial ignores
    // lighting = a pure glowing face, visible through the glass; walls occlude everything but the window opening. Slightly larger than the opening.
    // v53.8 (the project owner 11-03: outside-window environment prototype, zero new geometry) — two-layer texture:
    // bottom layer = static backdrop (dawn gradient + sun halo + two mountain-ridge silhouette layers, drawn once on canvas with zero per-frame cost)
    const skyCv = document.createElement('canvas');
    skyCv.width = 1024; skyCv.height = 1024;
    {
      const sg = skyCv.getContext('2d')!;
      const grad = sg.createLinearGradient(0, 0, 0, 1024);
      grad.addColorStop(0, '#0d1430');    // top: deep blue (dark enough to read through the glass)
      grad.addColorStop(0.38, '#3a4876'); // middle: indigo
      grad.addColorStop(0.58, '#7d5f86'); // transition: dusk purple
      grad.addColorStop(0.68, '#ff9e5e'); // horizon: dawn orange (hugging the cloud line, brightened)
      grad.addColorStop(0.80, '#b06a58'); // below the sea of clouds: warm-dark
      grad.addColorStop(1, '#3a2c3a');    // bottom: dark
      sg.fillStyle = grad; sg.fillRect(0, 0, 1024, 1024);
      // Sun halo (above the cloud line, slightly right; core=1.0 white-hot, mid-ring warm orange widened = warmth still readable through the glass)
      const sun = sg.createRadialGradient(620, 610, 6, 620, 610, 360);
      sun.addColorStop(0, 'rgba(255,255,255,1)');
      sun.addColorStop(0.15, 'rgba(255,225,170,0.95)');
      sun.addColorStop(0.4, 'rgba(255,175,95,0.55)');
      sun.addColorStop(1, 'rgba(255,185,115,0)');
      sg.fillStyle = sun; sg.fillRect(0, 0, 1024, 1024);
      // Two mountain-ridge silhouette layers (abs(sin) yields peaks + secondary sawtooth; peak tops poke above the cloud-band top edge 640)
      const peaks = (yBase: number, amp: number, color: string, seed: number) => {
        sg.fillStyle = color; sg.beginPath(); sg.moveTo(0, 1024);
        for (let x = 0; x <= 1024; x += 4) {
          const m = (0.5 + 0.5 * Math.abs(Math.sin(x * 0.012 + seed))) * (0.7 + 0.3 * Math.sin(x * 0.035 + seed * 2.7));
          const y = yBase - amp * (0.25 + 0.75 * m);
          sg.lineTo(x, y);
        }
        sg.lineTo(1024, 1024); sg.closePath(); sg.fill();
      };
      peaks(740, 210, 'rgba(58,62,98,0.92)', 1.3);   // far layer: peak tops ≈y530 (110px above the cloud line), valleys 688–740 hidden in the cloud band
      peaks(700, 150, 'rgba(26,28,50,0.97)', 4.1);   // near layer: peak tops ≈y550, sharper and darker
    }
    const skyTex = new THREE.CanvasTexture(skyCv);
    skyTex.colorSpace = THREE.SRGBColorSpace;
    const sky = new THREE.Mesh(
      new THREE.PlaneGeometry(WIN_W, WIN_H),
      new THREE.MeshBasicMaterial({ map: skyTex })
    );
    sky.position.set(WIN_CX, WIN_CY, WIN_Z + 0.001); // innermost of the cavity (1mm against the wall)
    win.add(sky);
    // Upper layer = drifting cloud band: each soft blob is drawn twice at x/x+1024 to keep horizontal periodicity → RepeatWrapping + offset.x scroll
    // (mechanism same as the v53.4 marquee: GPU-side scroll with zero per-frame redraw; slow drift at 120s/lap)
    // v53.8 fix: the back wall is a solid box (no window cutout) — the original 3.8×4.4 panel sat at z-0.35 hidden behind the wall = dead geometry that could never be seen
    // (until v21 the outside-window "white sky" was actually glass self-emissive + wall color). Resized to the window opening, squeezed into the 1cm cavity
    // between glass (-3.99) and wall inner face (-4.0): under an orthographic camera's linear depth, a 0.004 gap ≈ hundreds of depth steps, no z-fight.
    const cloudCv = document.createElement('canvas');
    cloudCv.width = 1024; cloudCv.height = 1024;
    {
      const cg = cloudCv.getContext('2d')!;
      const rnd = (s: number) => { const x = Math.sin(s * 12.9898) * 43758.5453; return x - Math.floor(x); };
      const blob = (bx: number, by: number, r: number, a: number, warm: boolean) => {
        const g2 = cg.createRadialGradient(bx, by, r * 0.12, bx, by, r);
        g2.addColorStop(0, warm ? 'rgba(255,236,216,' + a + ')' : 'rgba(255,255,255,' + a + ')');
        g2.addColorStop(0.75, warm ? 'rgba(250,226,210,' + a * 0.5 + ')' : 'rgba(255,255,255,' + a * 0.5 + ')');
        g2.addColorStop(1, 'rgba(255,255,255,0)');
        cg.fillStyle = g2; cg.beginPath(); cg.arc(bx, by, r, 0, Math.PI * 2); cg.fill();
      };
      // Main band y640–850 (starting from the lower third of the window opening; the full texture = the whole window opening): 46 large soft blobs, upper edge warmer white = dawn-lit
      for (let i = 0; i < 46; i++) {
        const bx = rnd(i * 1.31 + 7) * 1024;
        const by = 640 + rnd(i * 2.17 + 3) * 210;
        const r = 60 + rnd(i * 3.7 + 11) * 95;
        const a = 0.6 + rnd(i * 7.3 + 29) * 0.35; // v53.8 contrast strengthened: still readable after passing through 55% blue glass
        const warm = by < 760 ? rnd(i * 5.1 + 41) > 0.35 : false;
        blob(bx, by, r, a, warm); blob(bx + 1024, by, r, a, warm); // periodic twin
      }
      // A few thin wisps above the main band (sparser, higher)
      for (let i = 0; i < 10; i++) {
        const bx = rnd(i * 11.3 + 50) * 1024;
        const by = 430 + rnd(i * 13.7 + 90) * 140;
        const r = 40 + rnd(i * 17.9 + 7) * 55;
        blob(bx, by, r, 0.2, true); blob(bx + 1024, by, r, 0.2, true);
      }
    }
    const cloudTex = new THREE.CanvasTexture(cloudCv);
    cloudTex.colorSpace = THREE.SRGBColorSpace;
    cloudTex.wrapS = THREE.RepeatWrapping;
    const clouds = new THREE.Mesh(
      new THREE.PlaneGeometry(WIN_W, WIN_H),
      new THREE.MeshBasicMaterial({ map: cloudTex, transparent: true, depthWrite: false })
    );
    clouds.position.set(WIN_CX, WIN_CY, WIN_Z + 0.002); // T17: 1mm in front of the sky panel, 2mm behind the night panel (z order back→front: sky+0.001→clouds+0.002→winNight+0.004→glass+0.01)
    win.add(clouds);
    // v54.0 window night panel (day-night cycle): night sky + stars + moon + dark ridges, z=−3.996 in front of the cloud sea (−3.998), behind the glass (−3.99);
    // MeshBasic self-emissive (night sky ignores lighting); opacity=N driven by tick, visible=false when N<0.02 for zero overhead
    const winNightCv = document.createElement('canvas');
    winNightCv.width = 1024; winNightCv.height = 1024;
    {
      const ng = winNightCv.getContext('2d')!;
      const ngrad = ng.createLinearGradient(0, 0, 0, 1024);
      ngrad.addColorStop(0, '#0a1428'); ngrad.addColorStop(0.7, '#16264a'); ngrad.addColorStop(1, '#1e3158'); // deep night blue → faint glow at the horizon
      ng.fillStyle = ngrad; ng.fillRect(0, 0, 1024, 1024);
      // 55 stars (above the ridgeline, py<560)
      const nrnd = (s: number) => { const x = Math.sin(s * 12.9898) * 43758.5453; return x - Math.floor(x); };
      for (let i = 0; i < 55; i++) {
        const bx = nrnd(i * 3.1 + 13) * 1024, by = nrnd(i * 4.7 + 29) * 560;
        ng.fillStyle = 'rgba(235,242,255,' + (0.3 + nrnd(i * 6.3 + 41) * 0.6) + ')';
        ng.beginPath(); ng.arc(bx, by, 1 + nrnd(i * 7.9 + 53) * 1.8, 0, Math.PI * 2); ng.fill();
      }
      // Moon (upper right, slightly center): radial halo + solid disc
      const moonG = ng.createRadialGradient(680, 260, 0, 680, 260, 110);
      moonG.addColorStop(0, 'rgba(225,236,255,0.55)'); moonG.addColorStop(1, 'rgba(225,236,255,0)');
      ng.fillStyle = moonG; ng.fillRect(560, 140, 240, 240);
      ng.fillStyle = 'rgba(233,241,255,0.95)'; ng.beginPath(); ng.arc(680, 260, 44, 0, Math.PI * 2); ng.fill();
      // Double ridge silhouettes (deeper than the horizon sky = silhouettes; abs(sin) peaks, same style as the day version)
      ng.fillStyle = '#14233f'; ng.beginPath(); ng.moveTo(0, 1024);
      for (let px = 0; px <= 1024; px += 8) ng.lineTo(px, 640 - Math.abs(Math.sin(px * 0.008 + 1.2)) * 110);
      ng.lineTo(1024, 1024); ng.closePath(); ng.fill();
      ng.fillStyle = '#0d1a33'; ng.beginPath(); ng.moveTo(0, 1024);
      for (let px = 0; px <= 1024; px += 8) ng.lineTo(px, 760 - Math.abs(Math.sin(px * 0.011 + 3.4)) * 150);
      ng.lineTo(1024, 1024); ng.closePath(); ng.fill();
    }
    const winNightTex = new THREE.CanvasTexture(winNightCv);
    winNightTex.colorSpace = THREE.SRGBColorSpace;
    const winNightMat = new THREE.MeshBasicMaterial({ map: winNightTex, transparent: true, opacity: 0, depthWrite: false });
    const winNight = new THREE.Mesh(new THREE.PlaneGeometry(WIN_W, WIN_H), winNightMat);
    winNight.position.set(WIN_CX, WIN_CY, WIN_Z + 0.004); // 2mm in front of the cloud sea (+0.002), behind the glass (+0.01) (+z = toward observer)
    winNight.visible = false;
    win.add(winNight);
    // Wooden frame (four sides, thickness 0.14, depth 0.1)
    const FT = 0.14, FD = 0.1;
    const frameDefs = [
      [WIN_W + 2 * FT, FT, WIN_CY + WIN_H / 2 + FT / 2], // top
      [WIN_W + 2 * FT, FT, WIN_CY - WIN_H / 2 - FT / 2], // bottom
    ];
    for (const [w, h, y] of frameDefs) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, FD), matWinWood);
      m.position.set(WIN_CX, y, WIN_Z + 0.05);
      m.castShadow = true; m.receiveShadow = true;
      win.add(m);
    }
    for (const dx of [-1, 1]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(FT, WIN_H + 2 * FT, FD), matWinWood);
      m.position.set(WIN_CX + dx * (WIN_W / 2 + FT / 2), WIN_CY, WIN_Z + 0.05);
      m.castShadow = true; m.receiveShadow = true;
      win.add(m);
    }
    // Cross mullion → 2×2 four panes
    const mullH = new THREE.Mesh(new THREE.BoxGeometry(WIN_W, 0.07, 0.06), matWinWood);
    mullH.position.set(WIN_CX, WIN_CY, WIN_Z + 0.03);
    win.add(mullH);
    const mullV = new THREE.Mesh(new THREE.BoxGeometry(0.07, WIN_H, 0.06), matWinWood);
    mullV.position.set(WIN_CX, WIN_CY, WIN_Z + 0.03);
    win.add(mullV);
    // ---- v17: left/right curtains (left 4 folds / right 2 folds, narrower folds) + top curtain box (original image: flat-topped arch, width ≈1.6× window width) ----
    const makeCurtain = (w: number, folds: number) => {
      const geo = new THREE.PlaneGeometry(w, WIN_H + 0.5, 24, 1);
      const p = geo.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const x = p.getX(i);
        p.setZ(i, Math.sin(((x + w / 2) / w) * Math.PI * folds * 2) * 0.1); // folds complete folds
      }
      geo.computeVertexNormals();
      // Single-period vertical stripes (±15% beige), repeat.x=folds in phase with the geometry wave
      const cv = document.createElement('canvas');
      cv.width = 128; cv.height = 8;
      const g2 = cv.getContext('2d')!;
      for (let px = 0; px < 128; px++) {
        const t = 0.85 + 0.3 * (0.5 + 0.5 * Math.sin((px / 128) * Math.PI * 2));
        const v = Math.round(217 * t);
        g2.fillStyle = 'rgb(' + Math.round(v * 0.75) + ',' + Math.round(v * 0.89) + ',' + v + ')'; // v51.18 (curtains should be pale blue) beige → pale blue, v=blue channel 217×0.85–1.15
        g2.fillRect(px, 0, 1, 8);
      }
      const tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.RepeatWrapping;
      tex.repeat.x = folds;
      const m = new THREE.Mesh(
        geo,
        new THREE.MeshStandardMaterial({ color: 0xffffff, map: tex, roughness: 1.0, side: THREE.DoubleSide })
      );
      m.castShadow = true;
      return m;
    };
    const curtainTop = 6.06; // curtain box bottom edge (v18)
    const curtainCY = curtainTop - (WIN_H + 0.5) / 2;
    // v24: box restored slightly wider than the window frame → cloth back to v22 size/position (box width 2.808, half-width 1.404):
    // left cloth's left edge flush with the box left edge, right cloth's right edge 0.042 from the box right edge (same relationship as v22)
    const curtainL = makeCurtain(0.7, 4); // left: 4 folds (v24: back to 0.7)
    curtainL.position.set(0.008, curtainCY, WIN_Z + 0.11); // box left edge -0.504 + half-width 0.35
    win.add(curtainL);
    const curtainR = makeCurtain(0.45, 2); // right: 2 folds (v24: back to 0.45)
    curtainR.position.set(1.8965, curtainCY, WIN_Z + 0.11); // box right edge 2.304 − 0.042 − half-width 0.225
    win.add(curtainR);
    // Curtain box (v20: still too tall → total height halved again: box 0.2→0.1, arch r 0.2→0.1, bottom edge 6.06 unchanged, total height 0.4→0.2). Original image: flat-topped arch, deep golden wood color
    const matVal = new THREE.MeshStandardMaterial({ color: 0xb08d5f, roughness: 0.85 });
    const VW = (WIN_W + 0.28) * 1.04; // v24: rebased on the window frame's total width (incl. vertical frames 0.28) ×1.04 — the curtain box / windowsill right side was narrower than the window frame, should be slightly larger. Windowsill linked via the same VW
    const valBox = new THREE.Mesh(new THREE.BoxGeometry(VW, 0.1, 0.3), matVal);
    valBox.position.set(WIN_CX, 6.11, WIN_Z + 0.15);
    valBox.castShadow = true;
    const valArch = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, VW, 20, 1, false, 0, Math.PI), matVal);
    valArch.rotation.z = Math.PI / 2; // half-cylinder axis along X, arch face upward
    valArch.position.set(WIN_CX, 6.16, WIN_Z + 0.15);
    valArch.castShadow = true;
    win.add(valBox);
    win.add(valArch);
    // v19: windowsill (width same as curtain box, depth slightly less than the box, wooden; original image: simple thin cuboid slab, straight front edge)
    const sill = new THREE.Mesh(new THREE.BoxGeometry(VW, 0.18, 0.3), matWinWood);
    sill.position.set(WIN_CX, 2.94, WIN_Z + 0.15); // bottom edge below the frame base 3.025
    sill.castShadow = true;
    sill.receiveShadow = true;
    win.add(sill);
    house.add(win); // window rotates with house
    // ---- v29: object #1 Omen (black tower + green glowing logo, the protagonist; the project owner signed off on the room being final on 10-29, then work started) ----
    // Target-image measured: black tower at the desk's back-left corner, front side (toward the window wall) upper-middle green diamond logo (center y≈0.6H),
    // horizontal seam grille on the side; proportions calibrated via direct axes and converted ≈ height:width:depth 1.85:1:1.6 (finalized in v3).
    // Real photo (Omen 30L): matte-black slim tall box, two antennas on the top rear (re-discuss in v3). Desk not built yet → temporarily placed on the ground at the future desk position, final position goes into the JSON scene table.
    // State channel: 'omen-logo' (online = green glowing), named while modeling
    const OMEN_W = 0.78, OMEN_H = 1.44, OMEN_D = 1.25; // v3: re-measured via direct-axis calibration (target image's two wall axes 45/44.4px per unit ≈ orthographic): front edge 35.3px→W=0.78, side edge 55.7px→D=1.25, bounding-box height 96px purely vertical→H=1.44; height:width:depth=1.85:1:1.6. Both v1/v2 conversions were wrong (v1's bounding-box height included the top face's unfold, v2 wrongly applied isometric-factor decomposition)
    const omen = new THREE.Group();
    omen.name = 'omen'; // v33.4: added naming (getObjectByName consistency, used by multi-camera scripts / occlusion checks)
    // Side-panel grille texture (real unit = triangle-hole array → simplified horizontal seams, upgrade in v2)
    const grilleCv = document.createElement('canvas');
    grilleCv.width = 128; grilleCv.height = 128;
    const gg = grilleCv.getContext('2d')!;
    gg.fillStyle = '#101317'; gg.fillRect(0, 0, 128, 128);
    gg.fillStyle = '#313b4a';
    for (let gy = 6; gy < 128; gy += 12) gg.fillRect(10, gy, 108, 3); // v1.5: grille brightened (original #232a33 had too-low contrast)
    const grilleTex = new THREE.CanvasTexture(grilleCv);
    grilleTex.colorSpace = THREE.SRGBColorSpace;
    const matOmen = new THREE.MeshStandardMaterial({ color: 0x2a2e35, roughness: 0.8 }); // v55.8 T07: 0x232833→0x2a2e35 lifted one notch (edge trim must read; roughness 0.8 unchanged)
    const matOmenSide = new THREE.MeshStandardMaterial({ color: 0xffffff, map: grilleTex, roughness: 0.9 });
    const omenBody = new THREE.Mesh(
      // v5: small rounded corners on the edges (the original image's edges are slightly rounded) — RoundedBoxGeometry(r=0.04, seg 3);
      // inherits BoxGeometry's 6-material face grouping (grille texture on the +x face unchanged)
      new RoundedBoxGeometry(OMEN_W, OMEN_H, OMEN_D, 3, 0.04),
      [matOmenSide, matOmen, matOmen, matOmen, matOmen, matOmen] // six-face group order [+x,-x,+y,-y,+z,-z]: +x = grille side face
    );
    omenBody.position.y = OMEN_H / 2;
    omenBody.castShadow = true;
    omenBody.receiveShadow = true;
    omen.add(omenBody);
    // ---- v55.8 T07: Omen/NAS edge trim — 4 vertical corner lines + 0.012-thick bright line along the top outer edge (0x4a515c, shared material) ----
    // Chose: pure static Box placement (once at construction, zero per-frame allocation); both bodies share one matTrim (roughness 1.0, fully matte baseline).
    // Vertical corners: 0.012×0.012 cross-section, full height H, center inset 0.008 from the two adjacent faces (> half-thickness 0.006) — the inner corner embeds into
    //   the RoundedBox corner fillet (r=0.04/0.035), guaranteeing intersection with the body with no floating dark seam; the outer edge sits 0.002 inside the nominal face, reading as an edge-hugging bright line rather than a silhouette protrusion.
    // Top outer edge: the horizontal Box center sits at the 45° arc midpoint of the fillet band (distance from the face r·(1−1/√2)≈0.293r) — the box straddles the arc diagonally
    //   (inner corner embedded, outer corner ~0.008 outside the arc), reading as a top-edge bright line under isometric view; length = full W/D, ends intersect the vertical-corner volume → seamless corners.
    // Rejected: nominal corner-point centers (the whole line floats in the fillet gap ~0.008, exposing a dark seam in night phase) / flat planes hugging the top face (floating 0.013 off the arc).
    // Assumption: fillet r(0.04/0.035) ≫ 0.012; at ~72px/unit rendering, deviations below 0.01 are invisible. Invalidated if: r grows beyond 0.06 or a close-up camera is added.
    const matTrim = new THREE.MeshStandardMaterial({ color: 0x4a515c, roughness: 1.0 }); // T07: shared by both bodies (fully matte)
    const addEdgeTrim = (parent: THREE.Group, W: number, H: number, D: number, r: number) => {
      const t = 0.012;
      const insetV = 0.008; // vertical-corner inset (see block comment above)
      const offT = Math.round(r * 0.293 * 1000) / 1000; // top edge = 45° midpoint of the fillet arc (r·(1−1/√2)≈0.293r)
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const v = new THREE.Mesh(new THREE.BoxGeometry(t, H, t), matTrim);
          v.position.set(sx * (W / 2 - insetV), H / 2, sz * (D / 2 - insetV));
          parent.add(v);
        }
        const rx = new THREE.Mesh(new THREE.BoxGeometry(W, t, t), matTrim); // X-direction top edge (z=±)
        rx.position.set(0, H - offT, sx * (D / 2 - offT));
        parent.add(rx);
        const rz = new THREE.Mesh(new THREE.BoxGeometry(t, t, D), matTrim); // Z-direction top edge (x=±)
        rz.position.set(sx * (W / 2 - offT), H - offT, 0);
        parent.add(rz);
      }
    };
    addEdgeTrim(omen, OMEN_W, OMEN_H, OMEN_D, 0.04); // Omen fillet r=0.04
    // Green diamond logo (front +z face, a 45°-rotated square; glow feel = MeshBasicMaterial ignores lighting)
    const omenLogo = new THREE.Mesh(
      new THREE.PlaneGeometry(0.28, 0.28), // v4: diagonal ≈ 0.4 (the middle diamond a bit smaller)
      new THREE.MeshBasicMaterial({ color: 0x3dff8a })
    );
    omenLogo.rotation.z = Math.PI / 4;
    omenLogo.position.set(0, OMEN_H * 0.7, OMEN_D / 2 + 0.005); // v5: 0.6H→0.7H, moved up a bit more (the project owner)
    omenLogo.name = 'omen-logo';
    omen.add(omenLogo);
    // v4: logo glow = radial-gradient soft halo (want a glow effect, not just a larger pale-green diamond) —
    // radial-gradient CanvasTexture (bright center → 0 at the edge, smooth falloff), additive blending for a diffuse halo
    const glowCv = document.createElement('canvas');
    glowCv.width = 128; glowCv.height = 128;
    const ggl = glowCv.getContext('2d')!;
    const grad = ggl.createRadialGradient(64, 64, 0, 64, 64, 64);
    grad.addColorStop(0, 'rgba(61,255,138,0.55)');
    grad.addColorStop(0.35, 'rgba(61,255,138,0.28)');
    grad.addColorStop(1, 'rgba(61,255,138,0)');
    ggl.fillStyle = grad;
    ggl.fillRect(0, 0, 128, 128);
    const glowTex = new THREE.CanvasTexture(glowCv);
    const omenGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(0.52, 0.52), // v4.1: halo tightened to 1.9× the core (measured from the original image: the glow fades fast, gone by ~1.5-2×)
      new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    omenGlow.position.set(0, OMEN_H * 0.7, OMEN_D / 2 + 0.004); // v5: follows the logo upward
    omenGlow.renderOrder = 5;
    omen.add(omenGlow);
    // ---- v6: RGB fan fluorescence (side + front RGB fan glow effects, per the real-unit photo) ----
    // Each fan = bright ring + core light + outward halo (one CanvasTexture, additive blending); colors per the photo:
    // CPU mid-mounted = blue-white, rear-upper = magenta-purple, inside the front glass window = blue-white
    const makeFanTex = (stroke: string, rgb: string) => {
      const cv = document.createElement('canvas');
      cv.width = 128; cv.height = 128;
      const fg = cv.getContext('2d')!;
      const halo = fg.createRadialGradient(64, 64, 0, 64, 64, 64);
      halo.addColorStop(0, `rgba(${rgb},0.55)`);
      halo.addColorStop(0.45, `rgba(${rgb},0.22)`);
      halo.addColorStop(1, `rgba(${rgb},0)`);
      fg.fillStyle = halo; fg.fillRect(0, 0, 128, 128);
      fg.strokeStyle = stroke; fg.lineWidth = 7; // outer bright ring
      fg.beginPath(); fg.arc(64, 64, 34, 0, Math.PI * 2); fg.stroke();
      fg.globalAlpha = 0.7; fg.lineWidth = 3; // inner circle
      fg.beginPath(); fg.arc(64, 64, 20, 0, Math.PI * 2); fg.stroke();
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    };
    const fanBlue = makeFanTex('#9fd8ff', '159,216,255');
    const addFan = (tex: THREE.Texture, size: number, px: number, py: number, pz: number, name: string) => {
      const f = new THREE.Mesh(
        new THREE.PlaneGeometry(size, size),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
      );
      f.position.set(px, py, pz);
      f.renderOrder = 6;
      f.name = name; // state channel: fan light (the agent layer binds GPU util / fan speed)
      omen.add(f);
    };
    // v7 (drop the side fans, keep the front ones)
    addFan(fanBlue, 0.55, 0, OMEN_H * 0.22, OMEN_D / 2 + 0.006, 'omen-fan-front'); // front · lower half, blue-white
    // v52.7 full-load marker ring (the project owner 11-02: when GPU util>90%, add a bright ring around the fan circle so full load reads at a glance)
    // Independent mesh, doesn't touch the fan texture: under additive blending base=0 (color×0=black) means fully invisible; positioned hugging the fan ring's outer edge
    // (fan bright ring measured outer radius r≈0.16: tex 34/64 × 0.275 world units), z pushed 0.002 further forward to avoid z-fighting
    const fanRing = new THREE.Mesh(
      new THREE.RingGeometry(0.175, 0.21, 48),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    fanRing.position.set(0, OMEN_H * 0.22, OMEN_D / 2 + 0.008);
    fanRing.renderOrder = 7;
    fanRing.name = 'omen-fan-ring'; // state channel: full-load marker (util>90 → 1.2, otherwise 0 = invisible)
    omen.add(fanRing);
    omen.position.set(-0.285, T_FLOOR + 1.236, 2.885); // v50.4i: the project owner "move it onto the big desk" → left end of desk-1 top (desktop top 1.236) // v40.1: moved forward 0.15 (−2.6→−2.45) — after #11 bookcase was enlarged flush to the back wall, avoid its depth; v41.5: moved forward 0.08 more (bookcase ×1.1 front edge −3.067, restore ~7.2cm z gap)
    house.add(omen);
    // ---- v30: object #2 NAS (Asustor cabinet position) ----
    // Target-image measured (3× zoom crop ÷3 → original px; the two wall axes 45/44.4px/unit): near-cube,
    // front edge 76px→W1.68, vertical edge 75px→H1.67, side edge 73px→D1.65; recessed band on the front top
    // with cyan-blue vertical LED bars (v30.1: squares, shrunk) + a standalone green light at the far right (power LED, v30.1); lower ~60% is 5 vertical drive-bay doors
     // (3 horizontal heat vents at the door bottoms); rounded edges; printer stacked on the top face (object #4 arrives later)
    const NAS_W = 1.05; // v30.2: the project owner — the NAS overall is too big, even bigger than the Omen, shrink it (was 1.7×1.65×1.65, volume 3× the Omen)
    const NAS_H = 1.0;
    const NAS_D = 1.0;
    const nas = new THREE.Group();
    nas.name = 'nas';
    const matNAS = new THREE.MeshStandardMaterial({ color: 0x343a44, roughness: 0.85 }); // v55.8 T07: 0x2e3440→0x343a44 lifted one notch (same as Omen, edge-trim contrast)
    const nasFrontTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 512; cv.height = 512;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#1c2027'; fg.fillRect(0, 0, 512, 512);
      // Recessed top LED band (v30.1: slightly narrowed, leaving room for the square lights)
      fg.fillStyle = '#14171c';
      fg.fillRect(30, 44, 456, 70);
      // Cyan-blue square LEDs (v30.1: squares, smaller than the original slim bars, spacing widened to read as a light group; 5 blocks centered left-of-middle)
      const bw = 50, bh = 50; // squares (original 26×92 slim bars → squared and shrunk)
      for (let i = 0; i < 5; i++) {
        fg.fillStyle = '#37c4f0';
        fg.fillRect(60 + i * 78, 54, bw, bh);
      }
      // Far right = green power LED (v30.1: independent of the band, slightly larger as an accent; per the original image's power LED)
      fg.fillStyle = '#3dff8a';
      fg.fillRect(458, 57, 34, 34);
      // Lower part: 5 vertical drive-bay doors
      for (let i = 0; i < 5; i++) {
        const x = 28 + i * 94;
        fg.fillStyle = '#262b33';
        fg.fillRect(x, 176, 82, 306);
        fg.fillStyle = '#14171c'; // door-bottom heat grille: 3 horizontal vents
        for (let s = 0; s < 3; s++) fg.fillRect(x + 14, 432 + s * 15, 54, 5);
      }
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const matNASFront = new THREE.MeshStandardMaterial({ map: nasFrontTex, roughness: 0.8 });
    const nasBody = new THREE.Mesh(
      new RoundedBoxGeometry(NAS_W, NAS_H, NAS_D, 3, 0.035), // v30.2: box shrunk, fillet narrowed proportionally
      [matNAS, matNAS, matNAS, matNAS, matNASFront, matNAS] // front = +z = idx4
    );
    nasBody.position.y = NAS_H / 2;
    nas.add(nasBody);
    addEdgeTrim(nas, NAS_W, NAS_H, NAS_D, 0.035); // NAS fillet r=0.035 (shares matTrim)
    // Cyan-blue light glow (state channel: nas-led breathing light = disk I/O, bound by the agent layer; v30.1: shrunk + squared)
    const nasGlowTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 128; cv.height = 128;
      const fg = cv.getContext('2d')!;
      const g = fg.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, 'rgba(55,196,240,0.5)');
      g.addColorStop(1, 'rgba(55,196,240,0)');
      fg.fillStyle = g; fg.fillRect(0, 0, 128, 128);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const nasLed = new THREE.Mesh(
      new THREE.PlaneGeometry(0.75, 0.3),
      new THREE.MeshBasicMaterial({ map: nasGlowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    nasLed.position.set(-0.03, NAS_H * 0.85, NAS_D / 2 + 0.004);
    nasLed.renderOrder = 5;
    nasLed.name = 'nas-led';
    nas.add(nasLed);
    // Green light glow (state channel: nas-power = always-on power; v30.1: the far-right power LED)
    const powGlowTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 64; cv.height = 64;
      const fg = cv.getContext('2d')!;
      const g = fg.createRadialGradient(32, 32, 0, 32, 32, 32);
      g.addColorStop(0, 'rgba(61,255,138,0.6)');
      g.addColorStop(1, 'rgba(61,255,138,0)');
      fg.fillStyle = g; fg.fillRect(0, 0, 64, 64);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const nasPower = new THREE.Mesh(
      new THREE.PlaneGeometry(0.22, 0.22),
      new THREE.MeshBasicMaterial({ map: powGlowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    nasPower.position.set(0.42, NAS_H * 0.85, NAS_D / 2 + 0.004);
    nasPower.renderOrder = 5;
    nasPower.name = 'nas-power';
    nas.add(nasPower);
    nas.position.set(3.15, T_FLOOR, 3.15); // v50.4f: the project owner "leave gaps on both sides, don't snug them together" → 3.55→3.15 (NAS 1.05×1.0, ~0.35 gap on each edge) // v30.1: away from the window light column (front-right light pool x>0.5), placed in the evenly-lit left-center area so the true appearance is easy to judge
    house.add(nas);
    // ---- v31: object #3 Alienware laptop / Bonsai (lab laptop, RTX 3070L) ----
    // The sole modeling basis = the original product render notes/l3-ref-alienware.jpg (rear 3/4 view):
    // matte charcoal body + centered green glowing alien-head logo on the lid's upper third (v55.8 T07 cyan→green) + etched geometric "A" on the lid's lower half (parallel fine lines,
    // non-emissive) + a full-width continuous cyan light strip along the rear top edge (bending down around the corners) + rear left/right honeycomb grilles (center recess with 2×USB + DC) +
    // two audio ports + Kensington slot on the right side + opening angle ~110° + cyan keyboard backlight.
    // Size: machine offline, DMI unavailable → m15-series real dimensions (35.8×24.5cm) × the Omen's same-image anchor (1 unit ≈ 27cm):
    // W1.32 / base depth 0.91 / base height 0.08 / lid depth 0.86 / lid thickness 0.06. In the target render it sits at the rear-corner desk, screen facing the room center
    // (white, slightly pale-blue glowing) → the screen face is the visible subject under isometric view; the logo faces the wall (invisible within ±40° rotation, faithful modeling).
    // State channels (named while modeling): alienware-logo (green alien head, brand always-on; v55.8 T07 cyan→green) / alienware-strip
    // (rear strip, online = lit) / alienware-screen (screen, GPU util → brightness) / alienware-key (cyan keyboard backlight)
    const AW_W = 1.12, AW_BASE_D = 0.77, AW_BASE_H = 0.07, AW_LID_D = 0.73, AW_LID_H = 0.05; // v31.3: whole thing ×0.85 ("a bit smaller again")
    const CYAN = 0x00e5ff;
    const aw = new THREE.Group();
    aw.name = 'alienware';
    // Keyboard face (+y): cyan backlight = pale-cyan key fill, dark key gaps showing through as a grid (Ch56: don't use canvas roundRect)
    const awKeyTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 512; cv.height = 384;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#14171c'; fg.fillRect(0, 0, 512, 384);
      const cw = 44, chh = 30, gap = 5, x0 = 38; // v31.3: keys smaller and denser ("keys a bit too big"): 9 columns × 5 rows + space row
      const cell = (cx: number, cy: number, w: number, h: number) => {
        fg.fillStyle = 'rgba(0,229,255,0.16)'; fg.fillRect(cx, cy, w, h);
      };
      for (let r = 0; r < 5; r++) {
        for (let c = 0; c < 9; c++) cell(x0 + c * (cw + gap), 30 + r * 35, cw, chh);
      }
      // Space row: keys on both sides + a space spanning the middle five columns
      for (let c = 0; c < 9; c++) if (c >= 2 && c <= 6) continue; else cell(x0 + c * (cw + gap), 205, cw, chh);
      cell(x0 + 2 * (cw + gap), 205, 5 * cw + 4 * gap, chh);
      // Trackpad (front-center, no backlight)
      fg.fillStyle = '#1b2027'; fg.fillRect(176, 252, 160, 96);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    // Rear panel (-z): left/right honeycomb grilles + center recess (2×USB + indicator hole + DC power jack)
    const awRearTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 512; cv.height = 32;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#171b21'; fg.fillRect(0, 0, 512, 32);
      const hex = (cx: number, cy: number, r: number) => {
        fg.beginPath();
        for (let i = 0; i < 6; i++) {
          const a = (Math.PI / 3) * i + Math.PI / 6;
          const x = cx + r * Math.cos(a), y = cy + r * Math.sin(a);
          if (i === 0) fg.moveTo(x, y); else fg.lineTo(x, y);
        }
        fg.closePath();
        fg.fillStyle = '#0a0d11'; fg.fill();
        fg.strokeStyle = 'rgba(70,84,102,0.5)'; fg.lineWidth = 1; fg.stroke();
      };
      for (const [hx0, hx1] of [[0, 150], [362, 512]]) {
        for (let y = 6; y < 32; y += 8) {
          for (let x = hx0 + 6; x < hx1 - 2; x += 9) hex(x + ((y / 8) % 2) * 4, y, 3.4);
        }
      }
      fg.fillStyle = '#0b0e12'; fg.fillRect(170, 4, 172, 24);
      fg.fillStyle = '#05070a';
      fg.fillRect(186, 10, 34, 12); fg.fillRect(232, 10, 34, 12);
      fg.beginPath(); fg.arc(292, 16, 4, 0, Math.PI * 2); fg.fill();
      fg.beginPath(); fg.arc(318, 16, 8, 0, Math.PI * 2); fg.fill();
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    // Right side (+x): two audio ports + Kensington lock slot (toward the rear)
    const awSideTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 256; cv.height = 32;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#242a33'; fg.fillRect(0, 0, 256, 32);
      fg.fillStyle = '#0b0e12';
      fg.beginPath(); fg.arc(30, 16, 4.5, 0, Math.PI * 2); fg.fill();
      fg.beginPath(); fg.arc(58, 16, 4.5, 0, Math.PI * 2); fg.fill();
      fg.fillRect(88, 10, 26, 10);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const matAWBody = new THREE.MeshStandardMaterial({ color: 0x242a33, roughness: 0.7 }); // gunmetal base
    const matAWBottom = new THREE.MeshStandardMaterial({ color: 0x14171c, roughness: 0.9 });
    const matAWKey = new THREE.MeshStandardMaterial({ map: awKeyTex, roughness: 0.85 });
    const matAWRear = new THREE.MeshStandardMaterial({ map: awRearTex, roughness: 0.9 });
    const matAWSide = new THREE.MeshStandardMaterial({ map: awSideTex, roughness: 0.7 });
    const awBase = new THREE.Mesh(
      new RoundedBoxGeometry(AW_W, AW_BASE_H, AW_BASE_D, 3, 0.025),
      [matAWSide, matAWBody, matAWKey, matAWBottom, matAWBody, matAWRear] // [+x,-x,+y,-y,+z,-z]
    );
    awBase.position.y = AW_BASE_H / 2;
    awBase.castShadow = true;
    awBase.receiveShadow = true;
    awBase.name = 'alienware-key'; // state channel: key face (incl. cyan backlight)
    aw.add(awBase);
    // Hinge
    const awHinge = new THREE.Mesh(
      new THREE.BoxGeometry(AW_W * 0.72, 0.035, 0.06),
      new THREE.MeshStandardMaterial({ color: 0x101318, roughness: 0.8 })
    );
    awHinge.position.set(0, AW_BASE_H - 0.008, -AW_BASE_D / 2 + 0.03);
    awHinge.castShadow = true;
    aw.add(awHinge);
    // Lid (pivot = hinge line: flat when closed, rotate about X by -110° → upright, leaning back 20°)
    const awLidPivot = new THREE.Group();
    awLidPivot.position.set(0, AW_BASE_H, -AW_BASE_D / 2 + 0.012);
    awLidPivot.rotation.x = -110 * Math.PI / 180;
    aw.add(awLidPivot);
    // Lid outer face (+y, facing the wall): charcoal + etched geometric "A" on the lower half + green alien head on the upper half (emissiveMap glowing; v55.8 T07 cyan→green).
    // Canvas top = hinge side (the bottom in the open state), canvas bottom = free end (the top in the open state) — the A is upright: apex toward the free end (canvas lower side),
    // feet on the hinge side; the head sits 25-30% from the top edge (canvas y≈371).
    const awLidTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 512; cv.height = 512;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#1a1e25'; fg.fillRect(0, 0, 512, 512);
      // Engraved A = dark lines + one pale highlight (groove-bevel feel); feet on the canvas upper side (hinge side), apex below (free end)
      const leg = (xf: number, xa: number, off: number) => {
        fg.strokeStyle = 'rgba(0,0,0,0.8)'; fg.lineWidth = 5;
        fg.beginPath(); fg.moveTo(xf + off, 56); fg.lineTo(xa + off, 280); fg.stroke();
        fg.strokeStyle = 'rgba(255,255,255,0.25)'; fg.lineWidth = 2;
        fg.beginPath(); fg.moveTo(xf + off, 52); fg.lineTo(xa + off, 276); fg.stroke();
      };
      leg(150, 238, 0); leg(150, 238, 16); leg(150, 238, 32); // left leg: 3 parallel lines
      leg(362, 274, 0); leg(362, 274, -16); leg(362, 274, -32); // right leg
      for (const y of [160, 182, 204]) { // crossbar: 3 parallel lines
        const t = (280 - y) / 224;
        const xl = 150 + t * 88 + 12, xr = 362 - t * 88 - 12;
        fg.strokeStyle = 'rgba(0,0,0,0.8)'; fg.lineWidth = 6;
        fg.beginPath(); fg.moveTo(xl, y); fg.lineTo(xr, y); fg.stroke();
        fg.strokeStyle = 'rgba(255,255,255,0.25)'; fg.lineWidth = 2;
        fg.beginPath(); fg.moveTo(xl, y + 5); fg.lineTo(xr, y + 5); fg.stroke();
      }
      // Green alien head (glowing part: bright-green fill via emissiveMap; eye slits use the lid color as "cutouts" = non-emissive dark areas)
      // v55.8 T07: cyan #3df2ff→green #3dff7a (separates the Omen-green / NAS-blue identities)
      // v31.5: PIL-measured reference head outline = 22w×61h (aspect 0.36, a vertical egg shape), widest at the upper third, chin tapering
      // (50% width at 90% height). Canvas top = hinge side (open-state bottom) → **the head must be drawn upside-down**: skull top at the canvas lower side
      // (open-state top edge), chin tip at the canvas upper side (toward the A). True geometry w46×h162; perspective compresses the vertical further by ~50%.
      const hx = 256, hy = 355; // head center (v31.5g: moved down — skull top was 17px from the open-state top edge, too close; now 47px ≈ 9%; center is 31% from the top edge)
      fg.fillStyle = '#3dff7a'; // v55.8 T07: cyan→green (#3df2ff→#3dff7a)
      fg.beginPath();
      fg.moveTo(hx, hy - 52); // chin tip (bottommost in the open state, canvas upper side, toward the A)
      fg.bezierCurveTo(hx - 10, hy - 44, hx - 16, hy - 20, hx - 20, hy + 2); // jaw narrowing
      fg.bezierCurveTo(hx - 22, hy + 26, hx - 23, hy + 48, hx - 23, hy + 70); // widest region (w=46, v31.5f: +20% again)
      fg.bezierCurveTo(hx - 20, hy + 94, hx - 13, hy + 110, hx, hy + 110); // skull top (open-state top edge)
      fg.bezierCurveTo(hx + 13, hy + 110, hx + 20, hy + 94, hx + 23, hy + 70);
      fg.bezierCurveTo(hx + 23, hy + 48, hx + 22, hy + 26, hx + 20, hy + 2);
      fg.bezierCurveTo(hx + 16, hy - 20, hx + 10, hy - 44, hx, hy - 52);
      fg.closePath();
      fg.fill();
      fg.fillStyle = '#1a1e25'; // eye slits (slanted almonds: upper-quarter region in the open state; outer side higher = larger canvas y)
      fg.save(); fg.translate(hx - 16, hy + 48); fg.rotate(-0.6);
      fg.beginPath(); fg.ellipse(0, 0, 13, 7, 0, 0, Math.PI * 2); fg.fill();
      fg.restore();
      fg.save(); fg.translate(hx + 16, hy + 48); fg.rotate(0.6);
      fg.beginPath(); fg.ellipse(0, 0, 13, 7, 0, 0, Math.PI * 2); fg.fill();
      fg.restore();
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const matAWLid = new THREE.MeshStandardMaterial({ color: 0x1a1e25, roughness: 0.75 }); // lid one shade deeper than the base
    const matAWLidFace = new THREE.MeshStandardMaterial({
      map: awLidTex,
      emissive: 0xffffff, // emissiveMap is the same image: the bright-green head glows, the dark ground / dark A lines basically don't glow (v55.8 T07)
      emissiveMap: awLidTex,
      emissiveIntensity: 0.85,
      roughness: 0.75,
    });
    const awLid = new THREE.Mesh(
      new RoundedBoxGeometry(AW_W, AW_LID_H, AW_LID_D, 3, 0.02),
      [matAWLid, matAWLid, matAWLidFace, matAWLid, matAWLid, matAWLid] // +y = outer face (A engraving)
    );
    awLid.position.set(0, AW_LID_H / 2, AW_LID_D / 2);
    awLid.castShadow = true;
    awLid.receiveShadow = true;
    awLidPivot.add(awLid);
    // Screen (lid inner face -y, facing room center / viewer): white, slightly pale-blue self-emissive (the target render's screen face) + dark bezel
    const awScreenTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 256; cv.height = 192;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#101317'; fg.fillRect(0, 0, 256, 192);
      const g = fg.createRadialGradient(128, 96, 10, 128, 96, 130);
      g.addColorStop(0, '#ffffff');
      g.addColorStop(0.7, '#dcebf8');
      g.addColorStop(1, '#b9cfe4');
      fg.fillStyle = g; fg.fillRect(10, 8, 236, 176);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const awScreen = new THREE.Mesh(
      new THREE.PlaneGeometry(AW_W * 0.94, AW_LID_D * 0.92),
      new THREE.MeshBasicMaterial({ map: awScreenTex })
    );
    awScreen.rotation.x = Math.PI / 2; // plane defaults facing +z → rotate to the lid inner face (-y); once the lid stands up it faces the viewer squarely
    awScreen.position.set(0, -0.004, AW_LID_D / 2);
    awScreen.name = 'alienware-screen'; // state channel: screen (GPU util → brightness)
    awLidPivot.add(awScreen);
    // Logo glow (additive radial soft halo; the alien head itself is already merged into the lid texture's emissiveMap, see awLidTex)
    const awLogoGlowTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 128; cv.height = 128;
      const fg = cv.getContext('2d')!;
      const g = fg.createRadialGradient(64, 64, 0, 64, 64, 64);
      g.addColorStop(0, 'rgba(61,255,122,0.35)'); // v55.8 T07: follows the head's green (was rgba(0,229,255,·))
      g.addColorStop(1, 'rgba(61,255,122,0)');
      fg.fillStyle = g; fg.fillRect(0, 0, 128, 128);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const awLogoGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(0.18, 0.18), // v31.5: 0.24→0.18 (after the head got narrow, the old halo blurred the outline back into a round blob)
      new THREE.MeshBasicMaterial({ map: awLogoGlowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    awLogoGlow.position.set(0, AW_LID_H + 0.004, AW_LID_D * 0.694); // v31.5g: follows the head downward (0.725→0.694)
    awLogoGlow.rotation.x = -Math.PI / 2; // faces the lid outer side (+y); invisible from the default view (faces the wall), visible after a solo flip
    awLogoGlow.renderOrder = 5;
    awLogoGlow.name = 'alienware-logo'; // state channel: alien head (brand always-on)
    awLidPivot.add(awLogoGlow);
    // Rear cyan light strip (full-width continuous + short bent-down segments at both ends wrapping the corners)
    const matStrip = new THREE.MeshBasicMaterial({ color: CYAN });
    const awStrip = new THREE.Mesh(new THREE.BoxGeometry(AW_W * 0.99, 0.016, 0.012), matStrip);
    awStrip.position.set(0, AW_BASE_H - 0.026, -AW_BASE_D / 2 - 0.006);
    awStrip.name = 'alienware-strip'; // state channel: rear strip (online = lit)
    aw.add(awStrip);
    const awStripL = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.016, 0.10), matStrip);
    awStripL.position.set(AW_W * 0.495, AW_BASE_H - 0.026, -AW_BASE_D / 2 + 0.044);
    aw.add(awStripL);
    const awStripR = awStripL.clone();
    awStripR.position.x = -AW_W * 0.495;
    aw.add(awStripR);
    // Strip glow (vertical falloff halo, facing the -z face)
    const awStripGlowTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 128; cv.height = 64;
      const fg = cv.getContext('2d')!;
      const g = fg.createLinearGradient(0, 0, 0, 64);
      g.addColorStop(0, 'rgba(0,229,255,0)');
      g.addColorStop(0.5, 'rgba(0,229,255,0.55)');
      g.addColorStop(1, 'rgba(0,229,255,0)');
      fg.fillStyle = g; fg.fillRect(0, 0, 128, 64);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const awStripGlow = new THREE.Mesh(
      new THREE.PlaneGeometry(AW_W * 0.98, 0.1),
      new THREE.MeshBasicMaterial({ map: awStripGlowTex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    awStripGlow.position.set(0, AW_BASE_H - 0.03, -AW_BASE_D / 2 - 0.004);
    awStripGlow.rotation.y = Math.PI; // faces -z (rear-panel side)
    awStripGlow.renderOrder = 4;
    aw.add(awStripGlow);
    aw.position.set(1.05, T_FLOOR + 1.24, 2.885); // v50.4i: shifted right 0.225 to make room for the Omen
    aw.rotation.y = Math.PI / 2; // v53.5 (the project owner 11-02 "straighten the laptop, screen facing me"): body aligned along the long desk (long edge along x) → screen normal +x toward the room center / viewer side (dot with the view direction (1,1,1) is 0.577>0, so the screen state channel is readable), lid back against the +z wall side; v50.4j's facing-the-NAS orientation retired
    house.add(aw);
    // ── #4 printer HP ENVY 4520 (v32.0) ─────────────────────────────
    // Real-unit size (closed): W445×D367×H128mm (HP ENWW/Amazon 17.52×14.45×5.04in).
    // Target render: the printer sits on "the black cabinet's front row of blue LEDs" = the NAS top (the NAS code's v30.2 comment reserved
    // "printer stacked on the top face (object #4 arrives later)"); real scale shrunk 0.515× (W0.85 ≈ 80% of the NAS top width 1.05),
    // light-gray / silver-white compact all-in-one; state channels printer-led (job blink / online) + printer-paper (paper output).
    const PR_W = 0.85;
    const PR_H = 0.245;
    const PR_D = 0.70;
    const printer = new THREE.Group();
    printer.name = 'printer';
    const prFrontTex = (() => {
      const cv = document.createElement('canvas');
      cv.width = 512; cv.height = 160;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#d9dde3'; fg.fillRect(0, 0, 512, 160); // light-gray body
      // Control panel (right: 2.2" screen + button row; v32.1b: the whole black panel narrowed 172→118 — the project owner found the control screen too wide)
      fg.fillStyle = '#2a2e35'; fg.fillRect(384, 16, 118, 78);
      fg.fillStyle = '#101820'; fg.fillRect(394, 26, 58, 40); // display screen
      fg.strokeStyle = '#3a7888'; fg.lineWidth = 2; fg.strokeRect(394, 26, 58, 40);
      fg.fillStyle = '#4a5261'; // buttons
      for (let i = 0; i < 4; i++) { fg.beginPath(); fg.arc(398 + i * 20, 78, 5, 0, Math.PI * 2); fg.fill(); }
      for (let i = 0; i < 2; i++) { fg.beginPath(); fg.arc(480 + i * 14, 78, 5, 0, Math.PI * 2); fg.fill(); }
      // HP round logo (left)
      fg.fillStyle = '#2a2e35'; fg.beginPath(); fg.arc(84, 54, 24, 0, Math.PI * 2); fg.fill();
      fg.fillStyle = '#e8ebef'; fg.font = 'italic bold 26px sans-serif';
      fg.textAlign = 'center'; fg.textBaseline = 'middle'; fg.fillText('hp', 84, 56);
      // Paper-output slit (lower-middle) + output tray
      fg.fillStyle = '#3a3f47'; fg.fillRect(70, 112, 380, 6);
      fg.fillStyle = '#e8ebef'; fg.fillRect(60, 122, 400, 30);
      fg.fillStyle = '#c7ccd4'; fg.fillRect(60, 152, 400, 8);
      const tx = new THREE.CanvasTexture(cv);
      tx.colorSpace = THREE.SRGBColorSpace;
      return tx;
    })();
    const matPR = new THREE.MeshStandardMaterial({ color: 0xd9dde3, roughness: 0.6 });
    const matPRFront = new THREE.MeshStandardMaterial({ map: prFrontTex, roughness: 0.55 });
    const prBody = new THREE.Mesh(
      new RoundedBoxGeometry(PR_W, PR_H, PR_D, 3, 0.025),
      [matPR, matPR, matPR, matPR, matPRFront, matPR] // front = +z = idx4
    );
    prBody.position.y = PR_H / 2;
    printer.add(prBody);
    // ADF/scanner lid (top plate, slightly hovering; v32.1: 0.04→0.02; v32.2: thinned again 0.02→0.012)
    const prLid = new THREE.Mesh(
      new THREE.BoxGeometry(PR_W * 0.94, 0.012, PR_D * 0.92),
      new THREE.MeshStandardMaterial({ color: 0xc7ccd4, roughness: 0.6 })
    );
    prLid.position.y = PR_H + 0.006;
    printer.add(prLid);
    // Ejected paper (white sheet, state channel printer-paper; v32.1: comes out of the output slit — the slit
    // sits at 70% height on the front face (canvas y112/160); the paper hugs the slit, extends horizontally forward, far end tilted slightly down)
    const prPaper = new THREE.Mesh(
      new THREE.BoxGeometry(0.54, 0.003, 0.16), // v32.2: 0.36→0.41; v32.3: →0.47; v32.4: →0.54; v32.5: thickness 0.006→0.003
      new THREE.MeshStandardMaterial({ color: 0xf5f7fa, roughness: 0.9 })
    );
    prPaper.position.set(0, PR_H * 0.28, PR_D / 2 + 0.045);
    prPaper.rotation.x = 0.10;
    prPaper.name = 'printer-paper';
    printer.add(prPaper);
    // Status LED (green glow, state channel printer-led; agent layer binds: online = steady, job = blinking)
    const prLedGlow = (() => {
      const cv = document.createElement('canvas');
      cv.width = 128; cv.height = 128;
      const fg = cv.getContext('2d')!;
      const g = fg.createRadialGradient(64, 64, 4, 64, 64, 64);
      g.addColorStop(0, 'rgba(90, 230, 140, 0.9)');
      g.addColorStop(0.4, 'rgba(60, 200, 120, 0.35)');
      g.addColorStop(1, 'rgba(60, 200, 120, 0)');
      fg.fillStyle = g; fg.fillRect(0, 0, 128, 128);
      const tx = new THREE.CanvasTexture(cv);
      return tx;
    })();
    const prLed = new THREE.Mesh(
      new THREE.PlaneGeometry(0.07, 0.07),
      new THREE.MeshBasicMaterial({ map: prLedGlow, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    prLed.position.set(0.26, PR_H * 0.8, PR_D / 2 + 0.004);
    prLed.renderOrder = 5;
    prLed.name = 'printer-led';
    printer.add(prLed);
    printer.position.set(3.15, T_FLOOR + NAS_H, 3.15); // NAS top face (NAS height 1.0)
    printer.rotation.y = 0; // v53.6 (the project owner "handle the printer the same way"): aligned to the NAS top-face edges, front face (panel / output slit / LED) normal +z toward the room center / viewer side (the old 0.35 oblique placement retired)
    house.add(printer);
    // ── Object #5 tablet (v33.0: Samsung Tab Active3 + open low cabinet; target render = left-wall white open cabinet + tablet on stand, screen off) ──
    // Landing spot: left-wall corner area (-3.6, -3.4) — directly under the future whiteboard, left of the Omen (z-2.6) (matched to the target image)
    const TAB_CAB_W = 1.50, TAB_CAB_H = 2.15, TAB_CAB_D = 0.85; // W = along z (cabinet face width), D = along x (protrusion from the wall); v33.8: H→2.15; v33.11: D 0.55→1.10 (too shallow, double it); v50.7: D 1.10→0.85 (reduce the depth a bit)
    const tab = new THREE.Group();
    tab.name = 'tab';
    const matCab = new THREE.MeshStandardMaterial({ color: 0xd9c09a, roughness: 1.0 }); // v33.3: fully matte; v33.4: 0xf0ece4→0xd6cfbe (color a bit deeper); v35.0: 0xdccfb4 (warmed, still too gray); v35.1: 0xd9c09a (match the floor color 0xc9a878 as the same hue family, lifted one notch)
    const cabPanel = (w: number, h: number, d: number, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), matCab);
      m.position.set(x, y, z);
      m.castShadow = true; m.receiveShadow = true;
      tab.add(m);
    };
    // Open two shelves (six-panel assembly: back / left end / right end / bottom / top / mid panel; front open toward +x room center)
    // v33.2: panel thickness 0.03→0.02, mid panel 0.025→0.015 (outer coordinates unchanged); v33.6: cabinet raised, mid panel at the golden-section point 0.953 (61.8% of the 0.02..1.53 gap between bottom and top)
    cabPanel(0.02, TAB_CAB_H - 0.03, TAB_CAB_W, -(TAB_CAB_D / 2 - 0.02), (TAB_CAB_H - 0.03) / 2 + 0.01, 0);  // back (against the wall, embedded into the bottom/top panels)
    cabPanel(TAB_CAB_D - 0.02, TAB_CAB_H - 0.03, 0.02, 0, (TAB_CAB_H - 0.03) / 2 + 0.01, -(TAB_CAB_W / 2 - 0.01)); // left end
    cabPanel(TAB_CAB_D - 0.02, TAB_CAB_H - 0.03, 0.02, 0, (TAB_CAB_H - 0.03) / 2 + 0.01, TAB_CAB_W / 2 - 0.01);    // right end
    cabPanel(TAB_CAB_D, 0.02, TAB_CAB_W, 0, 0.01, 0);          // bottom
    cabPanel(TAB_CAB_D, 0.02, TAB_CAB_W, 0, TAB_CAB_H - 0.01, 0); // top (top face y=TAB_CAB_H)
    cabPanel(TAB_CAB_D - 0.1, 0.015, TAB_CAB_W - 0.08, 0, 1.31, 0); // mid panel (slightly inset; golden-section point recomputed in v33.8 — 61.8% of the 0.02..2.12 gap between bottom and top)
    // Tablet (landscape 16:10, stand tilted back ~10°, screen face toward +x; built locally facing +z, pivot rotated y=+90° to face +x)
    const tabletPivot = new THREE.Group();
    tabletPivot.rotation.y = Math.PI / 2; // front +z → room center +x
    const tabletTilt = new THREE.Group();
    tabletTilt.rotation.x = -0.262; // v33.2: -0.17(10°)→-0.262(15°) (the tilt wasn't enough)
    tabletPivot.add(tabletTilt);
    const tabBody = new THREE.Mesh(
      new RoundedBoxGeometry(0.82, 0.512, 0.03, 3, 0.02), // v33.8: 1.05 (over the 70% cap); v33.9: back to 0.82 = 73% of the laptop base width 1.12 (screen width 67%, landing in the 60-70% range)
      new THREE.MeshStandardMaterial({ color: 0x2b2f36, roughness: 0.5 }) // rugged charcoal body
    );
    tabBody.position.y = 0.286; // bottom edge sits on the stand base's top face (0.03)
    tabBody.castShadow = true; tabBody.receiveShadow = true;
    tabletTilt.add(tabBody);
    const tabScreen = new THREE.Mesh(
      new THREE.PlaneGeometry(0.75, 0.43), // v33.9: back to the 0.82 set
      new THREE.MeshStandardMaterial({ color: 0x14171c, roughness: 0.4 }) // v33.0 screen off (dark gray in the target image); the agent layer binds tab-screen (online = lit)
    );
    tabScreen.position.set(0, 0.286, 0.017); // front face (local +z)
    tabScreen.name = 'tab-screen';
    tabletTilt.add(tabScreen);
    // Stand (v33.1: base + support arm — the original kickstand's thin legs were occluded by the body and unreadable; vision judged "can't see a stand")
    const matStand = new THREE.MeshStandardMaterial({ color: 0x23272e, roughness: 0.6 });
    const tabBase = new THREE.Mesh(new THREE.BoxGeometry(0.39, 0.03, 0.25), matStand); // v33.9: back to the 0.82 set
    tabBase.position.set(0, 0.015, -0.01); // base sits on the cabinet surface (under the tablet)
    tabBase.castShadow = true;
    tabletPivot.add(tabBase); // v33.2: the base is outside the tilt group (flush horizontal on the cabinet surface, doesn't lean back with the tablet)
    const tabArm = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.19, 0.03), matStand);
    tabArm.position.set(0, 0.105, -0.071);
    tabArm.rotation.x = 0.622; // support arm: props diagonally from the base's rear edge (z-0.125, y0.03) up to the body's back plate (z-0.017, y0.18)
    tabletTilt.add(tabArm);
    tabletPivot.position.set(0, TAB_CAB_H + 0.005, 0.03); // v33.11: x 0.02→0 (after D was doubled, the tablet is centered on the top face)
    tab.add(tabletPivot);
    tab.position.set(-3.595, T_FLOOR, 2.3); // v53.7 (the project owner "move away from the bookcase by 1/5 of its body width" = cabinet width 1.5 × 0.2 = 0.30m, toward +z); v50.7: the project owner "it wasn't flush to the wall — keep it flush to the wall after all" → back plate x −4.00 flush to the left wall (−3.595 = −4.00 + D/2 − 0.02, D=0.85); v50.4d: z −2.5→+2.0 (under the whiteboard) // v33.11: group x -3.225
    house.add(tab);
    // ── Object #6 whiteboard / task-list board (v34.2: furniture batch withdrawn — the project owner "let's go through them one item at a time"; the whiteboard listed as its own object) ──
    // v34.1's "double it" referred to this board: 1.8×1.1→3.6×2.2 (×2). The furniture CC0 assets stay in src/twin/assets/furniture/ (for the furniture stage)
    const wbCv = document.createElement('canvas');
    wbCv.width = 410; wbCv.height = 320; // v56.0: 512×0.8=410 (board width ×0.8 narrowed in sync, preventing horizontal squashing of the TODO text ~18%)
    const wctx = wbCv.getContext('2d')!;
    const wbTex = new THREE.CanvasTexture(wbCv);
    wbTex.colorSpace = THREE.SRGBColorSpace;
    // v52.0: drawing factored into drawWb (redraw after the live-house data layer pulls real TODOs, §4.3 mapping table's todo row);
    // v51.8 centering recipe unchanged (each row horizontally centered by measured width under the current font, block y≈44..274, center ≈160 = canvas vertical midpoint)
    const wbcx = (t: string) => (410 - wctx.measureText(t).width) / 2; // left edge x after centering the row (width measured under the current font; v56.0 canvas is 410 wide)
    const WB_ITEMS_STATIC = ['Test TV layout', 'Check storage', 'Test recovery', 'Review dashboard'];
    const drawWb = (items: { text: string; done: boolean }[]) => {
      wctx.fillStyle = '#f5f5f2'; wctx.fillRect(0, 0, 410, 320); // v56.0 canvas width 512→410 (with the board face ×0.8)
      wctx.fillStyle = '#2b2f36'; wctx.font = 'bold 52px sans-serif'; wctx.fillText('TODO', wbcx('TODO'), 82);
      wctx.strokeStyle = '#3a3f46'; wctx.lineWidth = 4;
      wctx.beginPath(); wctx.moveTo(wbcx('TODO'), 98); wctx.lineTo(410 - wbcx('TODO'), 98); wctx.stroke(); // underline width follows the title's measured width (v56.0 canvas 410)
      wctx.fillStyle = '#5a616b'; wctx.font = '26px sans-serif';
      items.slice(0, 4).forEach((t, i) => {
        const label = (t.done ? '✓ ' : '□ ') + t.text;
        const text = label.length > 15 ? label.slice(0, 14) + '…' : label; // v56.0: 18→15 (a 410px canvas fits 15 full-width chars + margins; the old 18-char limit clipped edges)
        wctx.fillText(text, wbcx(text), 142 + i * 42); // v52.0 pitfall: measure the truncated string actually being drawn —
      }); // real TODO titles are 49–55 chars, 690–912px at full width over the canvas; measuring the full length → negative x → left edge clipped (measured xFull −89..−200)
      wbTex.needsUpdate = true;
    };
    drawWb(WB_ITEMS_STATIC.map((t) => ({ text: t, done: false }))); // first frame: static samples (overwritten with real values after the data layer's first successful fetch)
    const wb = new THREE.Group();
    wb.name = 'whiteboard';
    const matWBF = new THREE.MeshStandardMaterial({ color: 0xcfd6dd, roughness: 0.6 });
    const fb1 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.10, 2.96), matWBF); fb1.position.set(0, 1.15, 0); // v56.0: rail length 3.7×0.8
    const fb2 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.10, 2.96), matWBF); fb2.position.set(0, -1.15, 0); // v56.0: rail length 3.7×0.8
    const fb3 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.55, 0.10), matWBF); fb3.position.set(0, 0, 1.48); // v56.0: posts z ±1.85×0.8
    const fb4 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.55, 0.10), matWBF); fb4.position.set(0, 0, -1.48); // v56.0: posts z ±1.85×0.8
    const board = new THREE.Mesh(new THREE.PlaneGeometry(2.88, 2.2), // v56.0 (the project owner "reduce width by 20%"): 3.6×0.8=2.88, height 2.2 unchanged
      new THREE.MeshStandardMaterial({ map: wbTex, roughness: 0.9 }));
    board.position.x = 0.01;
    board.rotation.y = Math.PI / 2; // faces the room center (+x)
    [fb1, fb2, fb3, fb4, board].forEach((m) => { m.castShadow = true; wb.add(m); });
    wb.position.set(-3.965, 4.85, 2.0); // v56.0 (the project owner "position unchanged"): group position as-is — the face spans z 0.15..3.85→0.52..3.48 (center z=2.0 unmoved), the FOCUS aim point remains valid // v50.4b: the project owner "shift left toward the wall's left edge" → z −2.5→+2.0 (board width 3.6, front edge 0.15 from the front edge), height unchanged // v34.5: the project owner "a bit higher" → y 4.35→4.85; v41.4: x −3.73→−3.965 (separate from the wall by a small gap → flush to the wall, frame back embedded 5mm to avoid a seam)
    house.add(wb);
    (window as any).__twinWhiteboardTex = wbTex; // agent-layer dynamic TODO entry
    // ── Object #7 desk-1 (v36.0: furniture also goes item by item — the project owner; Quaternius Table CC0, ?raw inlined) ──
    // s2.0 = v36.3 (overall a bit smaller again, s2.4→2.0, ratio 1.5:1 unchanged); v36.2 position (0.3,1.35) room center
    // v36.2: the project owner "make it rectangular, refer to the original image" → the target render's 1.5:1 long-side depth (parallel to the window wall):
    // local x stretch ×1.4 (1.09→1.53) + rot.y 90° (long side turned to world z); face 2.03×3.14, gap on the NAS side 0.42
    // Exported MTL is all gray (0.64) → overridden with warm wood color; v36.1: 0xd4b98d still too gray → matched to the floor's original color 0xc9a878 (the project owner)
    const table1 = new THREE.Group();
    table1.name = 'table1';
    {
      const asset = FURN_ASSETS['Table'];
      const mts = new MTLLoader().parse(asset.mtl, '');
      const t1 = new OBJLoader().setMaterials(mts).parse(asset.obj);
      const matWood = new THREE.MeshStandardMaterial({ color: 0xc9a878, roughness: 0.85 });
      t1.traverse((c) => {
        const m = c as THREE.Mesh;
        if (!m.isMesh) return;
        m.material = matWood; // unified override (safe for an OBJ's multi-face shared instances: assigned per mesh separately)
        m.castShadow = true; m.receiveShadow = true;
      });
      t1.scale.set(2.0 * 1.4, 2.0, 2.0); // non-uniform: long side ×1.4; v36.3 overall s2.4→2.0 (a bit smaller again)
      t1.rotation.y = 0; // v50.4g: the project owner "rotate 90°" → long side turned along x (previously rotY π/2 with the long side along z)
      t1.position.set(0.825, T_FLOOR, 2.885); // v50.4g: flush to the lower-left edge (z+4) leaving 0.1, leaving 0.25 on the NAS's left side
      table1.add(t1);
    }
    house.add(table1);
    // ── Object #8 nightstand (v37.5: solid cube body — matched to the real reference image notes/l3-ref-room-true.jpg) ──
    // v37.1 Table s1.0→ low stool discarded; v37.2 box-style low cabinet → judged too small by eye; v37.3/v37.4 table-leg style → wrong match (used the wrong image), void;
    // v37.5 real image (the project owner resent): the small table beside the bed head = a solid cubic block (no legs / no open shelf / flat top), beige-gray cool tone,
    // height ≈ 1/2–3/4 of the headboard, width ≈ 1/3 of the bed width, ~5cm gap from the bed (imaginary bed: headboard ~0.95 / bed width ~1.4 → H0.60 / face 0.50×0.50);
    // the plant on the table belongs to the potted-plant queue, added later; v39.0 repositioned along with #10 bed: right side of the bed (x+ side, right of the headboard in the reference image)
    const nightstand = new THREE.Group();
    nightstand.name = 'nightstand';
    {
      const matNS = new THREE.MeshStandardMaterial({ color: 0xd0c9bb, roughness: 0.9 });
      const H = 0.45, W = 0.65, D = 0.65; // cube: height × along z × along x (v37.6 squashed and enlarged: width-to-height ratio 1.44)
      const box = new THREE.Mesh(new THREE.BoxGeometry(D, H, W), matNS);
      box.position.set(0, H / 2, 0);
      box.castShadow = true; box.receiveShadow = true;
      nightstand.add(box);
    }
    nightstand.position.set(2.7525, T_FLOOR, -3.4); // v51.5 (re-anchored after ×1.3: left edge 2.33 keeps a 0.1 gap from the bed's right edge): x 2.33..3.175
    nightstand.scale.setScalar(1.3); // v51.5 (nightstand 30% bigger again) unified group scale: face 0.65→0.845, height 0.45→0.585 (group origin = bottom-face center, bottom stays flush to the ground)
    house.add(nightstand);



    // #9 desk-2 (v38.1 under construction, pending eye judgment; v38.0's sidecab was a misread → the project owner corrected:
    // "I meant the table on the left of the bed head in the original image, with a laptop on it" = the light-wood small table on the left of the bed head in the real reference image
    // (original image: an opened silver-gray laptop + mouse spread on the desktop, a warm-color lamp above;
    // light-wood thin top + four square legs, no drawers; v38.2 the project owner "double it": top ×2;
    // v38.3 top changed to rectangular (reference image along-the-wall side: depth ≈1.5:1) → 1.44 (along x, flush to the back wall) × 0.96 (along z),
    // top height kept at standard desk height y0.72 (v38.4 legs 0.16², outer edges flush to the top face);
    // position (1.0, T_FLOOR, -3.52): under the back-wall window (window x -0.31~2.11), in the assumed bed area
    // (bed head against the back wall x≈2.5-3.5) to its left, right of the bookcase corner; the laptop/mouse/warm lamp on the table are separate objects, added later)
    const desk2 = new THREE.Group();
    {
      const wood = new THREE.MeshStandardMaterial({ color: 0xc9a878, roughness: 0.85 });
      const top = new THREE.Mesh(new THREE.BoxGeometry(1.44, 0.05, 0.96), wood);
      top.position.y = 0.72 - 0.025;
      desk2.add(top);
      const legG = new THREE.BoxGeometry(0.16, 0.67, 0.16); // v38.4: 0.12²→0.16² (could the desk legs be a bit thicker?)
      for (const sx of [-0.64, 0.64]) for (const sz of [-0.40, 0.40]) {
        const leg = new THREE.Mesh(legG, wood);
        leg.position.set(sx, 0.335, sz);
        desk2.add(leg);
      }
    }
    desk2.position.set(-1.25, T_FLOOR, -3.52); // v51.3 (move the small laptop table beside the bed toward the bed, basically close to the bed but still a small gap): x −2.54..−1.12→−1.97..−0.53, a 0.1 gap from the bed's left edge, back plate still flush to the back wall
    house.add(desk2);

    // ── Object #12 desktop laptop (v42.0: the 2nd machine on desk-2, screen lit; matched to the rear-desk position in the target render) ──
    // Target render: one opened silver-white laptop on the back-wall desk, screen lit (white, slightly pale-blue), a mouse to its right;
    // distinguished from #3 Alienware (front desk, cyan logo / rear light strip): this machine is a plain silver-white body, no logo / light strip, only the lit screen.
    // State channel (named while modeling): laptop2-screen (screen lit = GPU util / online).
    const L2_W = 0.50, L2_BASE_D = 0.36, L2_BASE_H = 0.022, L2_LID_D = 0.34, L2_LID_H = 0.016;
    const l2 = new THREE.Group();
    l2.name = 'laptop2';
    const matL2 = new THREE.MeshStandardMaterial({ color: 0xd6dade, roughness: 0.8, metalness: 0.15 }); // silver-white body (matte)
    const l2Base = new THREE.Mesh(new THREE.BoxGeometry(L2_W, L2_BASE_H, L2_BASE_D), matL2);
    l2Base.position.y = L2_BASE_H / 2;
    l2Base.castShadow = true; l2Base.receiveShadow = true;
    l2.add(l2Base);
    // Keyboard face (+y top face): light-gray key area + trackpad (Ch56: don't use roundRect)
    const l2KeyTex = (() => {
      const cv = document.createElement('canvas'); cv.width = 512; cv.height = 384;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#c6cbd0'; fg.fillRect(0, 0, 512, 384);
      fg.fillStyle = '#a9b0b8';
      for (let r = 0; r < 5; r++) for (let c = 0; c < 12; c++) fg.fillRect(22 + c * 38, 22 + r * 40, 30, 30);
      fg.fillRect(22 + 3 * 38, 228, 6 * 38 + 5 * 8, 30); // space bar
      fg.fillStyle = '#b6bcc4'; fg.fillRect(180, 274, 152, 88); // trackpad
      const tx = new THREE.CanvasTexture(cv); tx.colorSpace = THREE.SRGBColorSpace; return tx;
    })();
    const l2Key = new THREE.Mesh(new THREE.PlaneGeometry(L2_W * 0.9, L2_BASE_D * 0.82),
      new THREE.MeshStandardMaterial({ map: l2KeyTex, roughness: 0.9 }));
    l2Key.rotation.x = -Math.PI / 2; // top face pointing up
    l2Key.position.y = L2_BASE_H + 0.001;
    l2.add(l2Key);
    // Lid (hinge at the rear edge, standing forward ~105°)
    const l2LidPivot = new THREE.Group();
    l2LidPivot.position.set(0, L2_BASE_H, -L2_BASE_D / 2 + 0.008);
    l2LidPivot.rotation.x = -105 * Math.PI / 180;
    l2.add(l2LidPivot);
    const l2Lid = new THREE.Mesh(new RoundedBoxGeometry(L2_W, L2_LID_H, L2_LID_D, 3, 0.012),
      new THREE.MeshStandardMaterial({ color: 0xbfc4ca, roughness: 0.75 })); // lid slightly deeper
    l2Lid.position.set(0, L2_LID_H / 2, L2_LID_D / 2);
    l2Lid.castShadow = true; l2Lid.receiveShadow = true;
    l2LidPivot.add(l2Lid);
    // Screen (lid inner face, facing room center / viewer): white, slightly pale-blue self-emissive (screen lit)
    const l2ScreenTex = (() => {
      const cv = document.createElement('canvas'); cv.width = 256; cv.height = 192;
      const fg = cv.getContext('2d')!;
      fg.fillStyle = '#0e1116'; fg.fillRect(0, 0, 256, 192);
      const g = fg.createRadialGradient(128, 96, 8, 128, 96, 150);
      g.addColorStop(0, '#ffffff'); g.addColorStop(0.65, '#dbe9f6'); g.addColorStop(1, '#b3c6dd');
      fg.fillStyle = g; fg.fillRect(8, 6, 240, 180);
      const tx = new THREE.CanvasTexture(cv); tx.colorSpace = THREE.SRGBColorSpace; return tx;
    })();
    const l2Screen = new THREE.Mesh(new THREE.PlaneGeometry(L2_W * 0.9, L2_LID_D * 0.84),
      new THREE.MeshBasicMaterial({ map: l2ScreenTex }));
    l2Screen.rotation.x = Math.PI / 2; // plane defaults facing +z → rotate to the lid inner-face direction; once the lid stands up it faces the viewer squarely
    l2Screen.position.set(0, -0.004, L2_LID_D / 2);
    l2Screen.name = 'laptop2-screen'; // state channel: screen lit (GPU util → brightness)
    l2LidPivot.add(l2Screen);
    // Placement: desk-2's top surface (desk2 top world y = T_FLOOR+0.72), centered toward the rear (space on the right reserved for the mouse)
    l2.position.set(-1.25, T_FLOOR + 0.72, -3.56); // v51.3: moved right 0.55 along with desk2
    l2.rotation.y = 0; // v53.5 (the project owner 11-02 "straighten it, screen facing me"): body aligned along desk-2's edge → screen normal +z toward the room center (readable at 45° lateral from the isometric 0° view), lid back flush to the back wall; the 45° oblique placement from v42.0 retired
    house.add(l2);

    // ── Object #13 mouse (v45.0: right of the laptop on desk-2; reference-image reading = a gray-brown small oval mouse) ──
    // Reference (l3-ref-room-true.jpg crop via vision): one small mouse (gray-brown oval shape) to the right of the laptop, no other clutter.
    // Geometry: squashed sphere (long axis along local z ~0.11, width 0.07, height 0.045) + thin tail (cylinder r0.004 length 0.05, toward −z = wall side).
    // Fully matte roughness 1.0 (furniture-style red line); rot.y 45° same direction as laptop2 (in-use posture).
    // Placement (0.78, T_FLOOR+0.72, −3.42): ~0.09m gap to the right of laptop2's bounding box (x≤0.63 after rot45);
    // within the desktop x≤1.04 / z≥−3.04 ✓; nightstand (3.67,−3.4) far away ✓.
    const mouse = new THREE.Group();
    mouse.name = 'mouse';
    const matMouse = new THREE.MeshStandardMaterial({ color: 0x8a7d6f, roughness: 1.0 }); // gray-brown · fully matte
    const mouseBody = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), matMouse);
    mouseBody.scale.set(0.035, 0.026, 0.056); // ellipsoid: x width 0.07 / y height 0.052 / z length 0.112
    mouseBody.position.y = 0.026; // bottom flush to the desktop (no floating)
    mouseBody.castShadow = true; mouseBody.receiveShadow = true;
    mouse.add(mouseBody);
    const mouseTail = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 0.05, 8), matMouse);
    mouseTail.rotation.x = Math.PI / 2; // axis along z (extends toward the wall side)
    mouseTail.position.set(0, 0.02, -0.056 - 0.02);
    mouse.add(mouseTail);
    mouse.position.set(-1.62, T_FLOOR + 0.72, -3.42); // v53.5: follows laptop2 being straightened (after θ=0, the user's right-hand side = −x side), 0.085m from the body's edge, within the desktop ✓
    mouse.rotation.y = 0; // v53.5: straightened in the same direction as laptop2
    mouse.visible = false; // v45.1 (the project owner 10-31: "the mouse is optional, hidden by default") — optional item, hidden by default in the whole scene; still visible with ?solo=mouse (the solo loop sets visible by key)
    house.add(mouse);

    // ── Object #14 warm lamp (v46.0: wall lamp above desk-2; reference-image reading = drum-shaped warm-yellow fabric shade · glow on the wall) ──
    // Reference (l3-ref-room-true.jpg crop via vision): on the bare wall between the bookcase and the window, a short cylinder / drum shade,
    // top face off-white catching light, shade body transmitting light as warm orange-yellow (fabric / paper diffuse texture);
    // 30–50cm above the desktop, below the window top;
    // casts a soft circular warm glow of ~30–40cm radius on the wall (lighting the wall between the bookcase and the window).
    // Scene placement: directly above desk-2 (x 0.32), back-wall inner face (z −4.0); y = T_FLOOR+1.12 (desktop 0.72 + 0.40).
    // Geometry: back plate disc + short horizontal arm + drum shade (Cylinder axis along z) + off-white top cap; shade body emissive warm orange (translucent feel).
    const walllamp = new THREE.Group();
    walllamp.name = 'walllamp';
    const matLampShade = new THREE.MeshStandardMaterial({ color: 0xffc27a, emissive: 0xffb35c, emissiveIntensity: 0.4, roughness: 0.9 }); // v46.1: 0.75→0.4 (halved together with the light intensity)
    const matLampArm = new THREE.MeshStandardMaterial({ color: 0x6e5a44, roughness: 1.0 }); // dark wood / iron dark color
    const LAMP_Y = T_FLOOR + 1.30; // v46.1: after ×2 the drum bottom is 1.11, it must sit above laptop2's screen top 1.07 (the old 1.12 would clash with the screen corner)
    const lampPlate = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.024, 16), matLampArm);
    lampPlate.rotation.x = Math.PI / 2; // axis along z (vertical disc flush to the wall)
    lampPlate.position.set(0, 0, 0.012); // v46.1: whole item ×2; local z ≥0 (the group center is at the wall inner face −4.0, negative values = buried in the wall body)
    walllamp.add(lampPlate);
    const lampArm = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.024, 0.10, 8), matLampArm);
    lampArm.rotation.x = Math.PI / 2;
    lampArm.position.set(0, 0, 0.074); // 0.024–0.124: front edge of the back plate → rear edge of the shade body (×2)
    walllamp.add(lampArm);
    const lampShade = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.32, 24, 1, true), matLampShade);
    // v46.2: axis vertical (default Y axis, no rotation applied) — reference-image reading: top mouth facing up, bottom mouth facing down, an upright drum emitting light up and down;
    // the arm joins the drum's side at mid-height (side edge 0.124 = arm end, shade center 0.304 = 0.124 + r0.18)
    lampShade.position.set(0, 0, 0.304);
    lampShade.castShadow = true;
    (lampShade.material as THREE.Material).side = THREE.DoubleSide; // v46.0b: both open ends transmit light (inner faces visible = fabric-translucent feel)
    walllamp.add(lampShade);
    // v46.3: bright disc at the top mouth — ① covers the dark arm edge visible through the transparent top opening (root cause of the black dot) ② reference image: the top mouth is the brightest ellipse
    const lampTopMouth = new THREE.Mesh(new THREE.CircleGeometry(0.178, 24),
      new THREE.MeshBasicMaterial({ color: 0xffe9c4, side: THREE.DoubleSide }));
    lampTopMouth.rotation.x = -Math.PI / 2; // facing up
    lampTopMouth.position.set(0, 0.158, 0.304); // 2mm below the top rim (top rim at 0.16)
    walllamp.add(lampTopMouth);
    /* Glow picked warm white 0xffd9a0, keeping the gradient transparency and the one-time bake; rejected the yellow-green-leaning gradient.
     * Assumes the transparent plane keeps blending against the wall; reverify the warm light-pool hue if the wall color or blending mode changes. */
    const lampGlowTex = (() => {
      const cv = document.createElement('canvas'); cv.width = 256; cv.height = 256;
      const fg = cv.getContext('2d')!;
      const g = fg.createRadialGradient(128, 128, 10, 128, 128, 128);
      g.addColorStop(0, 'rgba(255,217,160,0.42)'); // v46.1: light intensity halved (0.85→0.42)
      g.addColorStop(0.45, 'rgba(255,217,160,0.18)');
      g.addColorStop(1, 'rgba(255,217,160,0)');
      fg.fillStyle = g; fg.fillRect(0, 0, 256, 256);
      const tx = new THREE.CanvasTexture(cv); tx.colorSpace = THREE.SRGBColorSpace; return tx;
    })();
    const lampGlow = new THREE.Mesh(new THREE.PlaneGeometry(0.9, 0.9),
      new THREE.MeshBasicMaterial({ map: lampGlowTex, transparent: true, depthWrite: false }));
    lampGlow.position.set(0, 0, 0.002); // 2mm in front of the wall (group center −4.0; negative values would bury it in the wall body)
    walllamp.add(lampGlow);
    const lampLight = new THREE.PointLight(0xffc46b, 0.275, 3, 2); // v46.1: 0.55→0.275 (the light was too strong, halved)
    lampLight.position.set(0, 0, 0.304); // shade center (vertical drum, side mid-height)
    walllamp.add(lampLight);
    walllamp.position.set(-0.7, LAMP_Y, -4.0); // back-wall inner face; x = desk-2 center
    house.add(walllamp);

    // ── Object #16 desk lamps ×2 (v48.0: code track; A = D-shaped shade on desk-2's window side / B = gooseneck ball shade on desk-1) ──
    // Reference reading (l3-ref-room-true.jpg whole-image localization → 3× crop gemini quantification, DECISIONS v48.0):
    //  - Lamp A: D-shaped / half-cylinder warm-yellow translucent shade + white thin straight rod + round base (base hidden behind the laptop);
    //    total height ≈ 1.3–1.5× the open-screen laptop (≈0.44m); positioned right-of-center toward the rear
    //  - Lamp B: small spherical warm-yellow glowing shade (bulb feel) + thin metal bent rod (gooseneck arc) + flat circular base plate;
    //    total height ≈ 2/3 of the laptop height (≈0.42m); positioned right of the laptop toward the front
    //  Both lamps emit warm-yellow light; state channels lampA-shade/lampB-shade (on / off / red-light, P3 data binding will finalize the mapping)
    const matLampAW = new THREE.MeshStandardMaterial({ color: 0xf0ede6, roughness: 0.8 }); // white rod / white base
    const matLampAShade = new THREE.MeshStandardMaterial({ color: 0xffd9a0, emissive: 0xffb35c, emissiveIntensity: 0.5, roughness: 0.9 }); // warm-yellow translucent shade
    const lampA = new THREE.Group();
    lampA.name = 'lampA';
    {
      const baseA = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.105, 0.03, 20), matLampAW);
      baseA.position.y = 0.015;
      baseA.castShadow = true;
      baseA.receiveShadow = true;
      lampA.add(baseA);
      const stemA = new THREE.Mesh(new THREE.CylinderGeometry(0.013, 0.013, 0.18, 8), matLampAW);
      stemA.position.y = 0.11; // 0.02–0.20 (v48.3: doesn't pierce the shade body, the top embeds 3cm under the bottom-mouth disc)
      stemA.castShadow = true;
      lampA.add(stemA);
      const shadeGrp = new THREE.Group();
      // v48.3: reference re-judged (native 3× crops of the original image, three independent vision passes cross-checked) → circular-section truncated-cone shade (narrow top, wide bottom, top mouth brightest and near-white, rod descending from the shade bottom's center)
      // Replaces v48.0's D-shaped half-cylinder (root cause of "white left / yellow right": two bright surfaces — the top sealing disc and the open inner wall — meet at the top mouth)
      const shadeA = new THREE.Mesh(
        new THREE.CylinderGeometry(0.10, 0.14, 0.24, 24, 1, true), matLampAShade);
      shadeA.name = 'lampA-shade'; // state channel (on / off / red-light)
      shadeA.castShadow = true;
      matLampAShade.side = THREE.DoubleSide; // open end transmits light (fabric feel)
      shadeGrp.add(shadeA);
      // Inner bright disc at the top mouth: reference "top mouth brightest, near pure white" (same recipe as the wall lamp's top-mouth bright disc), inset 5mm from the top rim
      const topGlowA = new THREE.Mesh(new THREE.CircleGeometry(0.098, 24),
        new THREE.MeshBasicMaterial({ color: 0xfff6e6, side: THREE.DoubleSide })); // near-pure-white, slightly warm (reference: top mouth brightest)
      topGlowA.rotation.x = -Math.PI / 2; // facing up
      topGlowA.position.y = 0.115;
      shadeGrp.add(topGlowA);
      // Sealing disc at the bottom mouth: reference "bottom closed", the rod joins the bottom center
      const mouthA = new THREE.Mesh(new THREE.CircleGeometry(0.14, 24), matLampAShade);
      mouthA.rotation.x = Math.PI / 2; // facing down
      mouthA.position.y = -0.12;
      shadeGrp.add(mouthA);
      shadeGrp.position.y = 0.29; // shade center (shade spans 0.17–0.41, total height ~0.41 unchanged)
      lampA.add(shadeGrp);
      const lightA = new THREE.PointLight(0xffc46b, 0.55, 3.5, 2); // v48.2: 0.4/2.5→0.55/3.5 (codex P1: forms a local warm light patch on the adjacent wall)
      lightA.name = 'lampA-light';
      lightA.position.set(0, 0.29, -0.08); // v48.2: biased 8cm toward the wall (light pool pressed onto the wall)
      lampA.add(lightA);
    }
    lampA.scale.setScalar(1.15); // v48.2: total height 0.41→0.47 (target 1.3–1.5× the open-screen laptop ≈0.43–0.50)
    lampA.position.set(-3.575, T_FLOOR + 0.02, 2.3); // v53.7: +0.30 as the tab cabinet moves away from the bookcase; v51.6 (move it into the tab cabinet's lower chamber): centered inside the tab group's bottom cavity (bottom-plate top edge 0.02, z = cabinet center 0)
    lampA.rotation.y = Math.PI / 2; // v51.6: light source local z−0.08 → world −x, light pool pressed onto the back plate (same intent as the original "light pool pressed onto the wall" design)
    house.add(lampA);

    const matLampBGold = new THREE.MeshStandardMaterial({ color: 0xd4a94f, roughness: 0.6 }); // gold base plate / bent rod
    const matLampBShade = new THREE.MeshStandardMaterial({ color: 0xffd9a0, emissive: 0xffc46b, emissiveIntensity: 1.0, roughness: 0.7 }); // spherical glowing shade (v48.3: 0.9→1.0, light one notch stronger again)
    const lampB = new THREE.Group();
    lampB.name = 'lampB';
    {
      const baseB = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.095, 0.024, 20), matLampBGold);
      baseB.position.y = 0.012;
      baseB.castShadow = true;
      baseB.receiveShadow = true;
      lampB.add(baseB);
      const neckGrp = new THREE.Group();
      const stubB = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 0.15, 8), matLampBGold);
      stubB.position.y = 0.099; // 0.024–0.174 (v48.3: +1cm, the arc-tail tube r0.012 embeds into the rod body — eliminates the seam break)
      stubB.castShadow = true;
      neckGrp.add(stubB);
      // v48.3: spherical pivot at the rod top (reference-crop evidence: "at the straight rod's top there is a small ball-shaped node (joint/knob), the bent rod joins out at a single point")
      // Ball r0.016 > rod/tube r0.012, fully wrapping the junction → visually fully connected
      const pivotB = new THREE.Mesh(new THREE.SphereGeometry(0.016, 12, 10), matLampBGold);
      pivotB.position.set(0, 0.164, 0); // same point as the arc's tail end (arc center 0.334 − R 0.17)
      pivotB.castShadow = true;
      neckGrp.add(pivotB);
      // Gooseneck arc: torus 1/4 arc (XY plane, group not rotated — the curve lies in the x–y plane and reads directly under isometric view;
      // v48.0 once rotated it into the y–z plane, where under isometric the arc collapsed into a straight line and the gooseneck couldn't be read). After rot.z −π/2 the tail end (0,−R)
      // joins the rod top (0,0.164), the head end (R,0) + arc center = (0.17,0.334) carries the ball; total height ~0.42 (reference ≈ 2/3 of the laptop height)
      const arcB = new THREE.Mesh(new THREE.TorusGeometry(0.17, 0.012, 8, 16, Math.PI / 2), matLampBGold);
      arcB.rotation.z = -Math.PI / 2;
      arcB.position.set(0, 0.334, 0);
      arcB.castShadow = true;
      neckGrp.add(arcB);
      const bulbB = new THREE.Mesh(new THREE.SphereGeometry(0.09, 20, 16), matLampBShade);
      bulbB.name = 'lampB-shade'; // state channel (on / off / red-light)
      bulbB.position.set(0.17, 0.334, 0);
      bulbB.castShadow = true;
      neckGrp.add(bulbB);
      const lightB = new THREE.PointLight(0xffc46b, 0.6, 3.0, 2); // v48.3: 0.4/2.5→0.6/3.0 (make the light one notch stronger again)
      lightB.name = 'lampB-light';
      lightB.position.set(0.17, 0.334, 0); // shade center
      neckGrp.add(lightB);
      lampB.add(neckGrp);
    }
    lampB.scale.setScalar(1.755); // v50.5: whole ×1.3 (the project owner "lamp 30% bigger") 1.35→1.755; total height 0.57→0.74m, desk-corner clearance ~0.15→~0.11m
    lampB.position.set(2.1, T_FLOOR + 1.236, 2.1); // v50.12: reverted (v50.11 moved the wrong object — the project owner pointed out it was the one under the window) → back to the rear-right corner of the long desk; v50.4m: rear-right corner
    lampB.rotation.y = Math.PI; // v50.4m: 180° (gooseneck head facing the desk center)
    house.add(lampB);

    // ── Object #17 carpet (v55.8 T10: warm striped 1.6×1.1 + fringe, moved to the central open space enclosed by bookcase / bed / desk-1) ──
    // Chose: carpet body BoxGeometry 1.1(x)×0.02×1.48(z) (thin-slab red line 0.02), top face covered with a pre-baked striped CanvasTexture
    //   (0xb5764a rust-orange base + 0xe9dcc3 cream stripes, stripes spanning the short edge, rust-orange ~65%), one 1.1×0.06 fringe plane at each end
    //   (alphaTest cut-out cream whisker lines, laid flat at +0.004) → total length 1.6 including fringe. Long edge along z = parallel to the bed's left side.
    //   Placement (−1.04, T_FLOOR, −0.2): footprint x −1.59..−0.49 / z −1.0..0.6.
    // Why: SAT pre-check (runtime Box3 measured footprints of each furniture piece, not the stale spec-sheet values — bed measured z up to +0.316, not 0.02):
    //   the room's floor-projection center (0,0) is occupied by the bed; the open space enclosed by bookcase(x≤−3.268)/bed(x≥−0.435,z≤0.316)/desk-1(z≥1.869)/desk-2(z≤−3.04)
    //   gives legal carpet-center ranges (5cm gap): with the long edge along z, cx∈[−2.668,−1.035], cz∈[−2.19,1.019].
    //   The open space's geometric center (−1.85,−0.6) is 79px on-screen from the floor-projection center (>acceptance 60px), so take the side of the legal region closest to the room center:
    //   cx hugs the bed's left edge leaving 5.5cm, cz=−0.2 (front edge 0.6 sits just before desk-1's desktop occlusion line — the z>0.58 segment is blocked by the desktop at ang0 view).
    //   Gaps: bed 0.055, desk-1 1.27, desk-2 1.96, bookcase 1.68; tab cabinet / nightstand / NAS / light-column lamp all far ✓.
    // Rejected: long edge along x (legal but on-screen centroid 51px, and more of the carpet falls into the bed's occlusion band); the strip between desk-1 and the bed's foot
    //   (the x∈[−2,1.08] segment is almost entirely occluded by the desktop, carpet invisible); fringe as a fine cylinder array (dozens of meshes, not worth it);
    //   carpet normal/bump maps (no readable gain under the fully-matte baseline).
    // Assumptions: furniture footprints per v55.7 code; ang0 orthographic isometric view (elevation ~34°).
    // Invalidated if: bed/desk-1/bookcase move (rerun SAT); resizing the carpet requires syncing the AO decal (the "dog carpet" row in addAoDecal) and the solo aim point.
    const CARPET_W = 1.1, CARPET_L = 1.6, FRINGE_L = 0.06; // W = along x, L = along z (including both fringe ends)
    const carpet = new THREE.Group();
    carpet.name = 'carpet';
    {
      const cCv = document.createElement('canvas');
      cCv.width = 128; cCv.height = 256; // POT (WebGL1/Ch56 mipmap requirement); u=x (short edge), v=z (long edge)
      const cg = cCv.getContext('2d')!;
      cg.fillStyle = '#b5764a';
      cg.fillRect(0, 0, 128, 256);
      cg.fillStyle = '#e9dcc3';
      cg.fillRect(0, 0, 6, 256); cg.fillRect(122, 0, 6, 256); // cream binding along the long edges
      // Cross bars (repeated along the long-edge direction): wide double bars at both ends + evenly spaced thin bars in the middle, symmetric layout
      const bands = [[10, 8], [24, 4], [60, 10], [98, 4], [124, 8], [150, 4], [188, 10], [228, 4], [238, 8]];
      for (let i = 0; i < bands.length; i++) cg.fillRect(0, bands[i][0], 128, bands[i][1]);
      const cTex = new THREE.CanvasTexture(cCv);
      cTex.colorSpace = THREE.SRGBColorSpace;
      const matTop = new THREE.MeshStandardMaterial({ map: cTex, roughness: 1.0 });
      const matSide = new THREE.MeshStandardMaterial({ color: 0xb5764a, roughness: 1.0 });
      const bodyL = CARPET_L - 2 * FRINGE_L;
      // BoxGeometry face order +x,−x,+y,−y,+z,−z → stripes only on the top face
      const c = new THREE.Mesh(new THREE.BoxGeometry(CARPET_W, 0.02, bodyL), [matSide, matSide, matTop, matSide, matSide, matSide]);
      c.position.y = 0.01;
      c.castShadow = true;
      c.receiveShadow = true;
      carpet.add(c);
      // Fringe: 64×16 transparent canvas drawing vertical whisker lines (canvas vertical = plane v = world z direction), alphaTest cut-out avoids sorting
      const fCv = document.createElement('canvas');
      fCv.width = 64; fCv.height = 16;
      const fg = fCv.getContext('2d')!;
      fg.fillStyle = '#e9dcc3';
      for (let x = 1; x < 64; x += 3) fg.fillRect(x, 0, 1, 16);
      const fTex = new THREE.CanvasTexture(fCv);
      fTex.colorSpace = THREE.SRGBColorSpace;
      const matFringe = new THREE.MeshStandardMaterial({ map: fTex, alphaTest: 0.5, roughness: 1.0, side: THREE.DoubleSide });
      const fGeo = new THREE.PlaneGeometry(CARPET_W - 0.04, FRINGE_L);
      for (let k = -1; k <= 1; k += 2) {
        const f = new THREE.Mesh(fGeo, matFringe);
        f.rotation.x = -Math.PI / 2;
        f.position.set(0, 0.004, k * (bodyL / 2 + FRINGE_L / 2));
        f.receiveShadow = true;
        carpet.add(f);
      }
    }
    carpet.position.set(-1.04, T_FLOOR, -0.2); // v55.8 T10: see the SAT pre-check in the block comment above; group origin = carpet bottom-face center
    house.add(carpet);

    // ── Object #18 dog (v50.1: first item of the agent-layer/GLB track — lying on #17 carpet; Blender procedural v3 preview gate passed, DECISIONS v50.0/v50.1) ──
    // Reference reading: light blue-gray short-haired medium-large dog, dark gray T-shirt + red collar, white muzzle/chest, lying posture with both front legs extended forward, drooping ears, tail flat on the carpet;
    // body length ≈ 87% of carpet length (total ~1.15m), head top ~0.34; asset long axis along local X (head at +X), origin = belly-bottom center (same convention as plant)
    const dog = new THREE.Group();
    dog.name = 'dog';
    parseGlb(BLENDER_ASSETS['Dog'], (root) => {
      root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
      dog.add(root);
    });
    // v50.1b: head direction −90°→−67.5° — the first version headed up-left on screen (read as "back to the camera"); in the reference image the dog's head points left-forward = toward the camera;
    // v55.8 T10: moved with the carpet to the central open space, lying at the carpet's +x+z corner (toward desk-1 / lampFront warm pool (1.4,1.1,2.2) and the lampB side).
    //   rotY −67.5°→−60° (+7.5°, within the ±15° authorization): world-z bounding box 1.11→~1.07, fits inside the 1.1-wide carpet without overhanging the edge;
    //   head direction (0.5,0,0.866) · toward-camera dot product 0.97 (still strongly facing the camera). Position (−1.20,·,0.0): carpet front end (+z = desk / warm-pool side),
    //   x taken from the carpet's −x half — measured footprint x −1.51..−0.83 / z −0.55..0.52, inside the carpet body x −1.59..−0.49 / z −0.94..0.54,
    //   ≥0.39 from the bed's left edge −0.435 (SAT ✓).
    //   Rejected: carpet +x half flush against the bed (first version x −0.89: at ang0 the dog body is blocked by the bed's foot board, only the head shows); dog at carpet center (farther from the warm pool).
    //   Invalidated if: carpet/bed move — occlusion must be re-verified with the same move.
    dog.rotation.y = -Math.PI / 3; // local +X (head) → world (0.5,0,0.866)
    dog.position.set(-1.2, T_FLOOR + 0.02, 0.0); // lying on the carpet's top face
    house.add(dog);

    // ── Object #19 cat (v50.3: GLB track; pure orange short-haired cat + khaki T-shirt with white print, sitting upright at the bamboo bookcase corner) ──
    // Reference reading (cat region 4× crops of l3-ref-room-true.jpg, Gemini two rounds + PIL pixel anchors): pure orange (no tabby), black dot eyes + black nose,
    // triangular upright ears; khaki short-sleeve T-shirt (white letter print on the chest), front paws showing below the hem; standard upright sit (hips on ground / hind legs bent flush to ground / forelegs vertical supporting);
    // facing the camera squarely; tail coil resting on the floor (asset local -y side = viewer's left). Seated head top ≈0.42, ear tips ≈0.48
    // Landing point (−2.27,T_FLOOR+0.01,−3.55): ~3cm gap from the bamboo bookcase's right edge −2.477, ~7cm gap from the bookcase's front edge −3.386;
    // SAT-separated from desk2 (x≥−0.40) / Omen tower (z≤−2.37) / bed (x≥1.1)
    // rot −45°: local +X (head) → world (0.707,0,0.707) facing the camera squarely (same "toward camera" semantics as dog); tail local -y → viewer's left
    const cat = new THREE.Group();
    cat.name = 'cat';
    parseGlb(BLENDER_ASSETS['Cat'], (root) => {
      root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
      cat.add(root);
    });
    cat.rotation.y = -Math.PI * 0.25; // local +X (head) → world (0.707,0,0.707)
    cat.position.set(-0.285, T_FLOOR + 1.236 + OMEN_H + 0.01, 2.885); // v51.4 (move the cat onto the Omen): sitting at the center of the Omen tower's top face (desk 1.236 + tower height 1.44), rotY −45° orientation unchanged (head toward the front-right corner)
    house.add(cat);

    // ── Object #20 corner RGB light-column lamp (v51.9: modeled from the Amazon product link the project owner sent, a.co/d/06nVyXog — CCACC Corner Floor Lamp) ──
    // Reference reading (product page 4 images, vision three rounds): slim vertical light column ~1.9m (square cross-section ~4cm), vertical glowing strip running the full length (RGB gradient, hero image
    // cyan-blue → white → magenta), dark matte flat round base at the bottom (Ø~15cm×3cm), 2cm small cap at the top; no cross arm, no lamp head; Christmas image front is clean → glowing strip on one side of the pole face.
    // Cross-section taken as square by majority vote (500px hero judged a square bar, 400px image judged "flat straight bar", only the Christmas image alone judged round)
    const lampcol = new THREE.Group();
    lampcol.name = 'lampcol';
    const matLampCol = new THREE.MeshStandardMaterial({ color: 0x1a1d22, roughness: 0.7, metalness: 0.3 }); // dark matte (base / pole body / top cap)
    const LAMP_COL_H = 1.9; // column height (mid of the reference 1.8–2.0m)
    const lcBase = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.075, 0.03, 24), matLampCol);
    lcBase.position.y = 0.015; // flat round base Ø15cm×3cm flush to the floor
    const lcPole = new THREE.Mesh(new THREE.BoxGeometry(0.04, LAMP_COL_H, 0.04), matLampCol);
    lcPole.position.y = 0.03 + LAMP_COL_H / 2; // square cross-section 4cm pole body
    const lcCap = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.02, 0.05), matLampCol);
    lcCap.position.y = 0.03 + LAMP_COL_H + 0.01; // top cap
    [lcBase, lcPole, lcCap].forEach((m) => { m.castShadow = true; m.receiveShadow = true; lampcol.add(m); });
    // Glowing strip: one narrow plane on the pole face (local +z) running the full length. v52.1 marquee (the project owner): the static cyan-blue → white → magenta
    // changed to a closed rainbow hue cycle — hue completes a full turn inside one tile, ends the same color (185°→185°), seamless under RepeatWrapping scrolling
    const lcGlowCv = document.createElement('canvas');
    lcGlowCv.width = 32; lcGlowCv.height = 256;
    const lcg = lcGlowCv.getContext('2d')!;
    const lcGrad = lcg.createLinearGradient(0, 0, 0, 256);
    lcGrad.addColorStop(0.00, 'hsl(185,95%,62%)');  // cyan-blue
    lcGrad.addColorStop(0.20, 'hsl(260,85%,68%)');  // purple
    lcGrad.addColorStop(0.40, 'hsl(330,85%,65%)');  // magenta
    lcGrad.addColorStop(0.60, 'hsl(25,95%,62%)');   // orange-red
    lcGrad.addColorStop(0.80, 'hsl(150,85%,55%)');  // green
    lcGrad.addColorStop(1.00, 'hsl(185,95%,62%)');  // back to cyan-blue (closed)
    lcg.fillStyle = lcGrad; lcg.fillRect(0, 0, 32, 256);
    const lcGlowTex = new THREE.CanvasTexture(lcGlowCv);
    lcGlowTex.colorSpace = THREE.SRGBColorSpace;
    lcGlowTex.wrapT = THREE.RepeatWrapping; // v52.1: vertical repeat → offset scrolling produces the marquee (zero per-frame repaint)
    const matLcGlow = new THREE.MeshStandardMaterial({ color: 0x111318, emissive: 0xffffff, emissiveMap: lcGlowTex, emissiveIntensity: 1.5, roughness: 1 }); // v54.0 hoisted to const (day-night cycle: emissive 0→1.5)
    const lcGlow = new THREE.Mesh(new THREE.PlaneGeometry(0.03, LAMP_COL_H - 0.04), matLcGlow);
    lcGlow.position.set(0, 0.03 + LAMP_COL_H / 2, 0.021); // flush to the +z pole face (width 3cm ≈ 3/4 of the pole edge length, reference "1/3–1/2 leaning wide" taken at the readable setting)
    lampcol.add(lcGlow);
    // Soft light: mid-band color of the gradient (white leaning pink) at low intensity — v51.7 just halved the window light, stay restrained here and don't steal the daylight's lead role
    const lcLight = new THREE.PointLight(0xffb0d8, 0.4, 2.5, 2);
    lcLight.position.set(0, 0.03 + LAMP_COL_H * 0.5, -0.25); // local −z = world (−0.707,−0.707) room-center side (light pool spills into the room)
    lampcol.add(lcLight);
    // v51.10 (the project owner "put it in the opposite wall corner and double it"): unified group scale ×2 (group origin = base bottom-face center → still flush to the floor after scaling):
    // pole 4cm×1.9m→8cm×3.8m, base Ø0.15→0.3, top cap 0.05→0.1; placement (−3.85,T_FLOOR,−3.85) = the opposite wall corner (diamond top corner = back-left corner) —
    // corner measured empty (long bookcase x≥−3.56, z≥−3.59; lamp column x≤−3.7, z≤−3.7 no overlap in either direction, 0.14m gap on the x side)
    lampcol.scale.setScalar(2); // v51.10: ×2 overall enlargement ("double it" = unified group scale, children inherit)
    lampcol.rotation.y = Math.PI * 0.25; // glowing face local +z → world (+0.707,+0.707): from the new corner position it faces the room center / camera diagonally (v51.9b first version's toward-camera semantics unchanged)
    lampcol.position.set(-3.85, T_FLOOR, -3.85);
    house.add(lampcol);

    // ── Wall-mounted neon "Home" sign: cursive lettering on a transparent background. ──
    // Form: double-layer strokeText — wide stroke ×2 + shadowBlur 52 = red-orange glow layer #ff4e1f; fine bright stroke #fff3ea = warm-white tube core (core width ≈ 1/10 of cap height, reference-image proportion)
    // Font: Dancing Script 700 (OFL open license, latin subset woff2 base64 inlined in neonFont.ts); first frame falls back to sans, texture redrawn once FontFace is ready
    // Transparent-background fix: v51.11 mounted only emissiveMap → diffuse alpha always 1 → whole plaque an opaque black board (pixel forensics: 188 dark pixels bbox 939..1077/215..293);
    //   added map: neonTex (diffuse texture carries the canvas alpha channel, blank area alpha=0 → truly transparent)
    // Size ×2: canvas 2048×680 / font 380px / plane 3.2×1.06m; plaque spans x −3.87..−0.67 (0.13m left wall gap, 0.36m from window's left edge), y 4.27..5.33 (1.13m above the shelf top)
    const neon = new THREE.Group();
    neon.name = 'neon';
    const neonCv = document.createElement('canvas');
    neonCv.width = 2048; neonCv.height = 680;
    const nc = neonCv.getContext('2d')!;
    nc.lineJoin = 'round'; nc.lineCap = 'round';
    const NEON_GLOW = '#9e9e9e'; // v53.10 (neon slow color-cycle): glow layer changed to 62% gray-white neutral (was #ff3322 v51.13) — the texture no longer bakes the hue,
    // hue is delegated to the material's color/emissive per-frame tint (multiplicative: white core = full tint, gray glow = 0.62×tint → keeps the "core one notch brighter than glow" hierarchy; TV Ch56 zero canvas repaint)
    const NEON_CORE = '#ffffff'; // v53.10: core layer changed to pure white (was #ff5a30 v51.14), after tint = pure neon color
    const NEON_TEXT_GLOW_BLUR = 26; // v54.3 (remove the center glow and see) 26→0 experiment; v54.4 (the text can have a glow) → restored 26 (restore chain 26→0→26)
    const NEON_TEXT = 'Home';
    const FRAME_X = 319, FRAME_Y = 29, FRAME_W = 1410, FRAME_H = 622, FRAME_R = 70; // v51.20 (larger text-frame margins + rounded corners) — text bbox 1190×442 expanded 110 left/right / 90 top/bottom (top/bottom limited by canvas 680; 90 margin still > half-stroke 22.5, no clipping), corner radius r70
    const drawNeon = (family: string) => {
      nc.clearRect(0, 0, 2048, 680);
      nc.font = `700 520px ${family}`; // v51.17 (bigger text) 380→520, text width 876→1190px on canvas (58%)
      nc.textAlign = 'center'; nc.textBaseline = 'middle';
      nc.shadowColor = NEON_GLOW; nc.shadowBlur = NEON_TEXT_GLOW_BLUR; // v54.3 (remove the center glow and see) text glow 26→0 experimental value (restore chain = 26); v53.10 neutral gray glow (was NEON_RED_ORANGE with baked hue → moved to material tint)
      const framePath = () => { // v51.20 rounded rectangle (arcTo four corners, radius FRAME_R; Ch56 compatible, no roundRect)
        nc.beginPath();
        nc.moveTo(FRAME_X + FRAME_R, FRAME_Y);
        nc.lineTo(FRAME_X + FRAME_W - FRAME_R, FRAME_Y);
        nc.arcTo(FRAME_X + FRAME_W, FRAME_Y, FRAME_X + FRAME_W, FRAME_Y + FRAME_H, FRAME_R);
        nc.lineTo(FRAME_X + FRAME_W, FRAME_Y + FRAME_H - FRAME_R);
        nc.arcTo(FRAME_X + FRAME_W, FRAME_Y + FRAME_H, FRAME_X, FRAME_Y + FRAME_H, FRAME_R);
        nc.lineTo(FRAME_X + FRAME_R, FRAME_Y + FRAME_H);
        nc.arcTo(FRAME_X, FRAME_Y + FRAME_H, FRAME_X, FRAME_Y, FRAME_R); // bottom-left rounded corner (corner=BL, going up along the left edge) — v54.6i mistakenly changed it to a degenerate same-point arc, since restored
        nc.lineTo(FRAME_X, FRAME_Y + FRAME_R);
        nc.arcTo(FRAME_X, FRAME_Y, FRAME_X + FRAME_W, FRAME_Y, FRAME_R);
        nc.closePath();
      };
      const rightEdgePath = () => { // v54.6i: only the right vertical edge + bottom-right corner (the thinnest far-side edge the TV repeatedly eats), locally thickened without touching the other three sides
        nc.beginPath();
        nc.moveTo(FRAME_X + FRAME_W, FRAME_Y + FRAME_R); // after the top-right rounded corner
        nc.lineTo(FRAME_X + FRAME_W, FRAME_Y + FRAME_H - FRAME_R); // right vertical edge
        nc.arcTo(FRAME_X + FRAME_W, FRAME_Y + FRAME_H, FRAME_X, FRAME_Y + FRAME_H, FRAME_R); // bottom-right rounded corner
      };
      nc.strokeStyle = NEON_GLOW; nc.lineWidth = 90; // the TV eats the right vertical edge (v51.21 recurrence chain): 45→60→90 (main frame; v54.6i switched to local thickening on the right edge, avoiding overall thickening that would push the top/bottom horizontal edges past the canvas and thin them via clipping)
      nc.shadowBlur = 40; // v51.21 26→40 frame cushion glow strengthened
      framePath(); nc.stroke(); // v51.20 rounded frame
      nc.lineWidth = 130; rightEdgePath(); nc.stroke(); // v54.6i glow layer: right vertical edge + bottom-right corner locally thickened 90→130 (TV repeatedly eats the thinnest far-side edge; thicken only this edge, don't touch the other three, avoiding canvas-clip thinning of the top/bottom edges)
      nc.lineWidth = 90; // restore main frame thickness
      nc.fillStyle = NEON_GLOW; // v53.10 text glow layer changed to neutral gray (was NEON_RED_ORANGE; v51.18 solid interior kept)
      nc.fillText(NEON_TEXT, 1024, 366.5); // v51.27 (text vertically centered in the frame) 340→366.5 — headless same-font measured ink bbox y 104..523 (midpoint 313.5) sits 26.5px above frame center 340; middle baseline ≠ optical center; after compensating, top/bottom margins ~71.5px each, equal
      nc.shadowBlur = 0; // text body layer: solid fill in core color (interior no longer hollow)
      nc.strokeStyle = NEON_CORE; nc.lineWidth = 90; // v54.6c frame core layer: 45→60→90 (same as glow layer, countermeasure for the TV panel eating thin lines)
      framePath(); nc.stroke(); // v51.20 rounded frame
      nc.lineWidth = 130; rightEdgePath(); nc.stroke(); // v54.6i core layer: right edge thickened (aligned with the glow layer, white core right edge thickens in sync)
      nc.lineWidth = 90;
      nc.fillStyle = NEON_CORE;
      nc.fillText(NEON_TEXT, 1024, 366.5); // v51.27 y synced with the glow layer (both layers at the same position, keeping glyph overlap)
    };
    drawNeon('"Dancing Script", sans-serif'); // first frame: browser falls back to sans automatically when the font isn't ready
    const neonTex = new THREE.CanvasTexture(neonCv);
    neonTex.colorSpace = THREE.SRGBColorSpace;
    const neonMat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: neonTex, emissive: 0xffffff, emissiveMap: neonTex, emissiveIntensity: 1.45 /* v51.21 1.1→1.25 raise brightness to keep thin lines; v54.6i 1.25→1.45 (dark-scene TV local dimming eats the right-edge thin line: brightening + local thickening, double insurance) */, transparent: true, roughness: 1 });
    // v53.10: initial tint = classic orange-red (HSL approximation of #ff5a30) → first frame matches the old look, then enters the color cycle
    const NEON_START_HUE = 0.055; // ≈20° orange-red
    const neonTint = new THREE.Color().setHSL(NEON_START_HUE, 0.9, 0.58);
    neonMat.color.copy(neonTint);
    neonMat.emissive.copy(neonTint);
    const neonPlane = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 1.06), neonMat);
    neon.add(neonPlane); // plane defaults facing +z = toward the room center (back wall z −4)
    // v54.5 key to the floating feel: displacement alone off the wall is invisible on a bare wall (no reference object) → add a projection on the wall, plaque floats ±0.07 above it → parallax = suspension
    // v54.6 ("can the dark area become a text shadow? much subtler"): rectangular dark pad → glyph-shaped soft shadow (glyph same font, same ratio as the plaque: 520px·256/2048≈64px, optical center y 313.5·128/680≈59, plus v51.27 baseline correction ~2px)
    {
      const shCv = document.createElement('canvas'); shCv.width = 256; shCv.height = 128;
      const shx = shCv.getContext('2d')!;
      const drawShadowNeon = (fam: string) => {
        shx.clearRect(0, 0, 256, 128);
        shx.font = `700 64px ${fam}`;
        shx.textAlign = 'center'; shx.textBaseline = 'middle';
        shx.fillStyle = 'rgba(8,12,16,0.55)'; shx.shadowColor = 'rgba(8,12,16,0.5)'; shx.shadowBlur = 14; // semi-transparent cool black + soft edge: readable by day, faint at night
        shx.fillText(NEON_TEXT, 128, 61);
      };
      drawShadowNeon('sans-serif'); // first frame sans fallback, redrawn in the .then below once FontFace is ready
      const shTex = new THREE.CanvasTexture(shCv);
      const neonShadow = new THREE.Mesh(new THREE.PlaneGeometry(3.4, 1.72), new THREE.MeshBasicMaterial({ map: shTex, transparent: true, opacity: 0.55, depthWrite: false })); // v54.6: pad 4.6×2.3→3.4×1.72 (wraps only the text + soft edge, no longer a full rectangle)
      neonShadow.rotation.y = Math.PI / 2; // same orientation as the plaque
      neonShadow.position.set(-3.99, 5.37, -1.35); // v54.6b drop offset 0.12→0.05 (was y 5.30); v54.6g (TV right vertical edge still clipped) whole plaque moved left z −1.75→−1.35 (+0.4 ≈ 20px on screen)
      house.add(neonShadow);
      try { // FontFace inline loading → redraw neon + text shadow + refresh textures (Ch56 supports it; on failure keep the sans fallback version)
        const face = new FontFace('Dancing Script', `url(data:font/woff2;base64,${NEON_FONT_B64}) format('woff2')`);
        document.fonts.add(face);
        face.load().then(() => { drawNeon('"Dancing Script", sans-serif'); neonTex.needsUpdate = true; drawShadowNeon('"Dancing Script", sans-serif'); shTex.needsUpdate = true; }).catch(() => {});
      } catch { /* no FontFace API → keep the sans fallback */ }
    }
    const neonLight = new THREE.PointLight(0xff5a30, 0, 3, 2); // v51.13: 0.5→0.4→0.3 more restrained; v53.10: initial value = start orange-red tint; v54.4 (turn off the center circular light spot) 0.3→0 — the circular color pool on the wall behind the plaque is cast by this lamp; the texture glow of the text/frame itself is unaffected
    neonLight.position.set(0, 0, 0.25);
    neon.add(neonLight);
    neon.rotation.y = Math.PI / 2; // v51.13 (move to the whiteboard's wall = left wall x −4, facing room center +x; same orientation as the whiteboard board)
    neon.position.set(-3.88, 5.42, -1.35); // v54.6b 0.12 off the wall; v54.6g (TV right vertical edge still clipped) whole plaque moved left z −1.75→−1.35 (+0.4 ≈ 20px on screen, plaque spans z −2.95..0.25, still flush to the left wall, doesn't touch the whiteboard z2.0);
    //   plaque top y 5.95 = strictly aligned with the whiteboard top (align top height with the whiteboard); plaque spans z −3.35..−0.15 (0.5m from the light column z −3.85 ✓, 0.35m from the whiteboard's left edge z 0.2 ✓, 0.96m clearance below wall top 6.91 ✓)
    house.add(neon);

    // ── Object #10 bed (v39.0: CC0 Quaternius Bed ?raw inlined, same pipeline as #7 desk-1) ──
    // Reference-image reading (l3-ref-room-true.jpg, vision + pixels two rounds): headboard flush to the back wall (right of the window), bed body extending
    // toward the room interior; cream mattress + light-wood base, light blue-gray blanket covering the rear half of the bed (folded edge in the middle), two pillows;
    // four material groups recolored per group: Wood/DarkBrown = frame → light wood, White = pillows → cream, Sheets = blanket → light blue-gray;
    // rot.y = −π/2: pillow end (local −X) → world −Z flush to the back wall, bed width local Z → world X;
    // s1.5: width (along x) 1.34 × length (along z) 2.15 × top 0.73 (headboard ≈ 1.6× the nightstand H0.45, within the reference-image "headboard 1/2–3/4" gauge)
    // position (2.6,T_FLOOR,−2.86) = mid of the assumed bed zone x≈2.5–3.5, head near the back wall (z−3.93); 0.21m gap left of desk2
    // v39.1: bed enlarged 50% (width/length ×2.25, height unchanged, top 0.73) with the layout rearranged accordingly — desk-2 moved left to yield the bed zone,
    // the nightstand's right edge reaches the floor edge; relative directions unchanged (desk left, cabinet right flanking the bed head)
    // v39.2 (bed slightly higher / headboard higher / the blue blanket is cotton or silk, very soft, corners should be round, with a little natural wrinkling):
    //   ① whole bed Y 1.5→1.6 (top 0.78) ② headboard anchored at the mattress surface ×1.3 (top 0.91 ≈ reference gauge 0.95)
    //   ③ Sheets hard-corner box removed → RoundedBox soft blanket (r0.07 rounded corners + low-frequency perturbation wrinkles + smoothed normals)
    const bed = new THREE.Group();
    bed.name = 'bed';
    {
      const asset = FURN_ASSETS['Bed'];
      const mts = new MTLLoader().parse(asset.mtl, '');
      const b = new OBJLoader().setMaterials(mts).parse(asset.obj);
      const matWood = new THREE.MeshStandardMaterial({ color: 0xc9a878, roughness: 0.85 });
      const matPillow = new THREE.MeshStandardMaterial({ color: 0xe8e2d4, roughness: 0.95 });
      const matBlanket = new THREE.MeshStandardMaterial({ color: 0xa9bfce, roughness: 0.88, vertexColors: true }); // v39.2: 0.95→0.88 (silk-like faint sheen); v39.3: vertexColors bakes wrinkle light/dark
      const partMat: Record<string, THREE.Material> = {
        Wood: matWood, DarkBrown: matWood, White: matPillow, Sheets: matBlanket,
      };
      b.traverse((c) => {
        const m = c as THREE.Mesh;
        if (!m.isMesh) return;
        const g = m.geometry;
        const arr0 = Array.isArray(m.material) ? m.material : [m.material];
        // v39.2-A headboard raised: anchored at the mattress surface y0.21 (all weld points of pillows/frame at y≤0.209 stay put → no cracks),
        //   Wood/DarkBrown pillow-end (x<−0.58) vertex y′ = 0.21 + (y−0.21)×1.3 → top 0.486→0.569 (local);
        //   pillows (White group) don't follow (they sit on the mattress, not stretched)
        if (g.groups.length && !g.index) {
          const pos = g.attributes.position;
          const frameV = new Set<number>();
          for (const gr of g.groups) {
            const nm = (arr0[gr.materialIndex ?? -1] as unknown as { name?: string })?.name ?? '';
            if (nm === 'Wood' || nm === 'DarkBrown')
              for (let i = gr.start; i < gr.start + gr.count; i++) frameV.add(i);
          }
          const Y0 = 0.21, FH = 1.9; // v39.3: 1.3→1.9 (at 1.3 the top is only 0.97, still visually short; top 0.486→0.734 local, ×1.7 = 1.25 world)
          for (let i = 0; i < pos.count; i++) {
            if (!frameV.has(i)) continue;
            const y = pos.getY(i);
            if (pos.getX(i) < -0.58 && y > Y0) pos.setY(i, Y0 + (y - Y0) * FH);
          }
        }
        // v39.2-B original blanket geometry removed (Sheets group, 5-face hard-corner box): rebuilt position/normal/uv via non-indexed
        //   reconstruction excluding that group's range; Sheets dropped from the material array, later materialIndex shifted accordingly
        if (g.groups.length) {
          const sIdx = g.groups.findIndex(
            (gr) => (arr0[gr.materialIndex ?? -1] as unknown as { name?: string })?.name === 'Sheets');
          if (sIdx >= 0) {
            const sg = g.groups[sIdx];
            // v39.3 fix: after deleting Sheets vertices, each group's start/count must be recomputed by old→new mapping —
            //   the v39.2 version missed this step, DarkBrown group (after Sheets) start off by 15 vertices → whole frame read wrong vertices
            //   (rendered stray geometry such as thin slivers at the bed foot)
            const pos = g.attributes.position;
            const del = new Uint8Array(pos.count);
            for (let i = sg.start; i < sg.start + sg.count; i++) del[i] = 1;
            const idx: number[] = [];
            for (let i = 0; i < pos.count; i++) if (!del[i]) idx.push(i);
            const oldToNew = new Map<number, number>();
            for (let k = 0; k < idx.length; k++) oldToNew.set(idx[k], k);
            for (const an of ['position', 'normal', 'uv'] as const) {
              const attr = g.attributes[an] as THREE.BufferAttribute | undefined;
              if (!attr) continue;
              const out = new Float32Array(idx.length * attr.itemSize);
              for (let k = 0; k < idx.length; k++) {
                const i = idx[k];
                for (let s = 0; s < attr.itemSize; s++) out[k * attr.itemSize + s] = attr.getComponent(i, s);
              }
              g.setAttribute(an, new THREE.BufferAttribute(out, attr.itemSize));
            }
            for (const gr of g.groups) {
              let first = -1, cnt = 0;
              for (let i = gr.start; i < gr.start + gr.count; i++) {
                const nn = oldToNew.get(i);
                if (nn === undefined) continue;
                if (first < 0) first = nn;
                cnt++;
              }
              if (first >= 0) { gr.start = first; gr.count = cnt; }
              else gr.count = 0;
            }
            g.groups.splice(sIdx, 1);
            for (const gr of g.groups) if ((gr.materialIndex ?? -1) > sIdx) gr.materialIndex!--;
            m.material = arr0.filter((_mt, i) => i !== sIdx);
          }
        }
        // v39.3-D original brick pillows removed: the reference image shows a single soft pillow (v39.0's "two" was a misjudgment, the white behind was the headboard) —
        //   in the White group, faces with max y > 0.2125 = pillow blocks above the mattress surface (64 full-width brick faces), deleted;
        //   mattress body (max y ≤ 0.212, 48 faces) kept. After deletion, each group's start/count recomputed by old→new index
        //   (White group precedes Wood, so Wood's start shifts by the amount deleted before it)
        {
          const wIdx = g.groups.findIndex(
            (gr) => (arr0[gr.materialIndex ?? -1] as unknown as { name?: string })?.name === 'White');
          if (wIdx >= 0) {
            const pos = g.attributes.position;
            const del = new Uint8Array(pos.count);
            for (const gr of g.groups) {
              if (gr.materialIndex !== wIdx) continue;
              for (let t = gr.start; t < gr.start + gr.count; t += 3) {
                const my = Math.max(pos.getY(t), pos.getY(t + 1), pos.getY(t + 2));
                if (my > 0.2125) { del[t] = del[t + 1] = del[t + 2] = 1; }
              }
            }
            let any = false;
            for (let i = 0; i < pos.count; i++) if (del[i]) { any = true; break; }
            if (any) {
              const idx: number[] = [];
              for (let i = 0; i < pos.count; i++) if (!del[i]) idx.push(i);
              const oldToNew = new Map<number, number>();
              for (let k = 0; k < idx.length; k++) oldToNew.set(idx[k], k);
              for (const an of ['position', 'normal', 'uv'] as const) {
                const attr = g.attributes[an] as THREE.BufferAttribute | undefined;
                if (!attr) continue;
                const out = new Float32Array(idx.length * attr.itemSize);
                for (let k = 0; k < idx.length; k++) {
                  const i = idx[k];
                  for (let s = 0; s < attr.itemSize; s++) out[k * attr.itemSize + s] = attr.getComponent(i, s);
                }
                g.setAttribute(an, new THREE.BufferAttribute(out, attr.itemSize));
              }
              // Order-preserving filtering: kept vertices within a group stay contiguous in the new array → start = mapping of first kept vertex, count = kept count
              for (const gr of g.groups) {
                let first = -1, cnt = 0;
                for (let i = gr.start; i < gr.start + gr.count; i++) {
                  const nn = oldToNew.get(i);
                  if (nn === undefined) continue;
                  if (first < 0) first = nn;
                  cnt++;
                }
                if (first >= 0) { gr.start = first; gr.count = cnt; }
                else gr.count = 0;
              }
            }
          }
        }
        // OBJLoader(r158) multiple usemtl = single Mesh + material array (geometry groups) — replace elements by name
        const arr = Array.isArray(m.material) ? m.material : [m.material];
        for (let i = 0; i < arr.length; i++) {
          const nm = (arr[i] as unknown as { name?: string }).name;
          arr[i] = partMat[nm ?? ''] ?? matWood;
        }
        if (!Array.isArray(m.material)) m.material = arr[0];
        m.castShadow = true; m.receiveShadow = true;
      });
      // v39.2-C soft blanket: original Sheets bbox x[−0.359,0.627]×y[0.040,0.212]×z[±0.351] (covering the bed's rear half, folded edge in the middle)
      //   → RoundedBox r0.07 rounded corners (cotton/silk corners not sharp) + low-frequency sin perturbation (a little natural wrinkling, amplitude 0.016
      //   local ≈ 2.6cm world) + computeVertexNormals smoothed normals (soft silk feel). Added after traverse finishes
      //   (adding during traverse would visit it in the same pass → its material gets recolored to wood)
      {
        const qGeo = new RoundedBoxGeometry(1.077, 0.172, 0.702, 8, 0.07); // v39.4: 0.986→1.077 (head end extended 9.4cm to press onto the white mattress)
        const qp = qGeo.attributes.position;
        const qc = new Float32Array(qp.count * 3); // v39.3: wrinkle light/dark baking (grayscale multiplier)
        for (let i = 0; i < qp.count; i++) {
          const x = qp.getX(i), y = qp.getY(i), z = qp.getZ(i);
          // v39.4: 15cm attenuation band at the head end — perturbation/bulge/light-dark fade to 0, head end lies flat against the mattress (the seam exposing the white base created the "two segments" illusion)
          const wend = THREE.MathUtils.smoothstep(x, -0.5385, -0.39);
          const big = Math.sin(x * 8.5 + z * 6.2 + 1.7) * Math.cos(z * 10.5 - x * 4.1);
          const fine = Math.sin(x * 21.0 - z * 16.0 + 0.4);
          qp.setY(i, y + (0.032 * big + 0.016 * fine) * wend); // v39.3: wrinkles deepened again (world ≈ 5cm relief)
          qp.setX(i, x + 0.012 * Math.sin(z * 13.0 + x * 7.5) * wend);
          qp.setZ(i, z + 0.012 * Math.cos(x * 14.0 + z * 8.5) * wend);
          // v39.3 wrinkle baking via vertex colors (geometric relief is <2px at this rendering scale, invisible — light/dark difference is what reads as wrinkles)
          const shade = 1 + (0.14 * big + 0.07 * fine) * wend; // v39.4: 0.10/0.05→0.14/0.07 (first setting too weak under rendering, wrinkles unreadable)
          qc[i * 3] = shade; qc[i * 3 + 1] = shade; qc[i * 3 + 2] = shade;
        }
        qGeo.setAttribute('color', new THREE.BufferAttribute(qc, 3));
        qGeo.computeVertexNormals();
        const q = new THREE.Mesh(qGeo, matBlanket);
        q.name = 'soft-quilt';
        q.position.set(0.0885, 0.126, 0); // v39.4: [−0.45,0.627] (previously 0.134/[−0.359,0.627], only 3mm overlap with the white mattress → seam exposed the white base)
        q.castShadow = true; q.receiveShadow = true;
        b.add(q);
      }
      // v39.3-E reference soft pillow (single): rounded bulging body, lifted in the middle, corners sagging, leaning ~35–40°, long edge parallel to the headboard
      //   (local Z), length:width ≈ 2:1 (0.53×0.27 local), thickness 0.13 (original brick pillow 0.07, clearly taller);
      //   white → light-blue gradient (vertex colors: bottom 0x86a9c6 → top 0xeae4d6, sampled from the reference RGB(105,140,172) brightened to compensate lighting)
      {
        const pGeo = new RoundedBoxGeometry(0.27, 0.13, 0.53, 5, 0.05);
        const pp = pGeo.attributes.position;
        for (let i = 0; i < pp.count; i++) {
          const x = pp.getX(i), y = pp.getY(i), z = pp.getZ(i);
          // Per-face Gaussian bulge (full and fluffy; avoids the `**` exponent operator to keep the Ch56 legacy gate)
          const bx = 0.020 * Math.exp(-(y / 0.10) * (y / 0.10)) * Math.exp(-(z / 0.22) * (z / 0.22));
          const by = 0.016 * Math.exp(-(x / 0.12) * (x / 0.12)) * Math.exp(-(z / 0.22) * (z / 0.22));
          const bz = 0.014 * Math.exp(-(x / 0.12) * (x / 0.12)) * Math.exp(-(y / 0.09) * (y / 0.09));
          // Fabric micro-texture (reference says "few wrinkles", amplitude kept small)
          const wr = 0.003 * Math.sin(x * 28.0 + z * 22.0 + 1.2);
          pp.setX(i, x + bx + wr);
          pp.setY(i, y + by + wr);
          pp.setZ(i, z + bz + wr);
        }
        pGeo.computeVertexNormals();
        // v39.3 gradient along the long axis x (visible pillow face: top end near the headboard = white → bottom end = light blue; the first version gradiented along thickness y and rendered all white — corrected)
        const col = new Float32Array(pp.count * 3);
        const cTop = new THREE.Color(0xeae4d6), cBot = new THREE.Color(0x86a9c6), cc = new THREE.Color();
        for (let i = 0; i < pp.count; i++) {
          const t = THREE.MathUtils.clamp((pp.getX(i) + 0.135) / 0.27, 0, 1); // x−0.135 = top end (white) → +0.135 = bottom end (blue)
          cc.copy(cTop).lerp(cBot, t);
          col[i * 3] = cc.r; col[i * 3 + 1] = cc.g; col[i * 3 + 2] = cc.b;
        }
        pGeo.setAttribute('color', new THREE.BufferAttribute(col, 3));
        const pillow = new THREE.Mesh(pGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }));
        pillow.name = 'soft-pillow';
        pillow.rotation.z = -0.55; // v39.3 sign fix: −0.55 makes the top end lean toward local −X (headboard side); +0.55 would fall toward the bed foot (seen in render)
        pillow.position.set(-0.575, 0.338, 0); // bottom (foot) end rests on the mattress surface 0.212, top corner leans on the headboard panel front −0.66
        pillow.castShadow = true; pillow.receiveShadow = true;
        b.add(pillow);
      }
      // v39.3-F solid headboard panel: the reference headboard is one rounded solid panel (not just posts + crossbar), filling the raised head frame
      //   local: thickness 0.06 (x −0.72~−0.66, the pillow's top corner −0.66 leans exactly on its front) × height 0.54 (y 0.205~0.745 ≈ raised top 0.734)
      //   × width 0.70 (z ±0.35, aligned with the head posts); r0.02 rounded corners; scales with b (world width 1.75 × height 0.92)
      {
        const hpGeo = new RoundedBoxGeometry(0.06, 0.54, 0.70, 4, 0.02);
        const hp = new THREE.Mesh(hpGeo, matWood);
        hp.name = 'head-panel';
        hp.position.set(-0.69, 0.475, 0);
        hp.castShadow = true; hp.receiveShadow = true;
        b.add(hp);
      }
      b.rotation.y = -Math.PI / 2;
      b.scale.set(2.5, 1.7, 2.5); // v39.3: X/Z 2.25→2.5 (width 2.23 × length 3.58), Y 1.6→1.7 (frame top 0.82, headboard 0.97)
      bed.add(b);
    }
    bed.position.set(0.9, T_FLOOR, -1.774); // v51.0: moved left 1.1 — headboard squarely facing the window (window center 0.9, new left/right edges −0.43/2.23 each overhang 0.12); v50.9: after ×1.2, re-anchored headboard flush to the back wall
    bed.scale.setScalar(1.2); // v50.9: the project owner "the bed is still small, enlarge 20%" unified group scale (W2.22→2.66, L3.57→4.28, top 1.41→1.69)
    house.add(bed);



    // ── Blender-track greenery (v42.2: first real asset of the GLB track, plant1 spherical shrub, on the bookcase top, target render ②) ──
    // Generated by gen_plant1.py: egg-shaped round-belly gray-white pot + medium-brown soil surface + dark green core + 200 small leaf blades (two green layers, dark and light),
    // metric 1:1 (total height ~0.26m: pot 0.13 + sphere 0.13)
    const plant1 = new THREE.Group();
    plant1.name = 'plant1';
    {
      parseGlb(BLENDER_ASSETS['Plant1'], (root) => {
        root.traverse((c) => {
          const m = c as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = true; m.receiveShadow = true;
        });
        plant1.add(root);
      }, (e) => console.error('plant1 GLB load fail', e));
    }
    // Placement: bookcase v41.5 transform (pos −3.265/T_FLOOR/−3.574, rotY −π/2, scale 2.0328/1.848/1.848)
    // top board local y 1.7963 → world T_FLOOR+3.319. v42.3b (target-image check): right pot moved to ~70% of the long axis
    // (x −2.99→−1.95). v42.3c (it's flush to the front edge, push it further in): z −3.22→−3.42 (~0.2m from the front edge)
    plant1.position.set(-1.95, T_FLOOR + 3.319, -3.42);
    // v42.2a ×1.5; v42.3c (size +30%) → ×1.95 (total height 0.26→0.51m)
    plant1.scale.set(1.95, 1.95, 1.95);
    house.add(plant1);

    // ── Blender-track greenery 2 (v42.3: plant2 spiky radiating leaves in white pot, left position on the bookcase top, target render ①) ──
    // Generated by gen_plant2.py: white cylindrical small pot + dark brown soil surface + 8 slender needle-like leaves (inner steep, outer gentle fountain rosette, two green layers)
    const plant2 = new THREE.Group();
    plant2.name = 'plant2';
    {
      parseGlb(BLENDER_ASSETS['Plant2'], (root) => {
        root.traverse((c) => {
          const m = c as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = true; m.receiveShadow = true;
        });
        plant2.add(root);
      }, (e) => console.error('plant2 GLB load fail', e));
    }
    // Placement: same top board as plant1, local z≈+0.10 → world x −3.45 (~19% of the top board's long axis, v42.3b target-image check: left pot 15-25%)
    // z −3.42: v42.3c moved back from −3.22 (flush to the front edge, put it further in; ~0.2m from the front edge)
    plant2.position.set(-3.45, T_FLOOR + 3.319, -3.42);
    // ×2.1 (v42.3a); v42.3c (+30%) → ×2.73 (total height 0.29→0.79m)
    plant2.scale.set(2.73, 2.73, 2.73);
    house.add(plant2);

    // ── Object #15 potted plant (v47.2: whole thing 20% bigger again (the original eye judgment); v47.1 P1 fixes — canopy narrowed + leaf color deepened; v47.0 reuses plant1 GLB as a second instance) ──
    // coding-agent gate (10-31, first review round): P1×3 — ① full spherical leaf cluster → laterally narrowed into an upright shrub cluster ② total height 1.3× cabinet height →
    // shrunk 0.88× to ~1.1× (reference 1.0–1.2×) ③ leaf color pale gray-green → lowered brightness and deepened; P2 pot shape (egg-shaped bulging belly → slightly tapered cylinder) left for the asset track
    // Reference reading (bed-region crop of l3-ref-room-true.jpg enlarged): cool-gray cylindrical pot (mouth slightly tapered, matte) + compact low shrub cluster growing upward
    // plant1 native total height ~0.26 → ×2.38 (1.98×1.2) total height ~0.62 (v47.2: 20% bigger on top of 0.51);
    // leaf canopy group (core + leaves_lo + leaves_hi) narrowed x/z ×0.6 about the central axis, y unchanged (pot/soil not shrunk)
    const plant4 = new THREE.Group();
    plant4.name = 'plant4';
    {
      parseGlb(BLENDER_ASSETS['Plant1'], (root) => {
        root.traverse((c) => {
          const m = c as THREE.Mesh;
          if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; }
        });
        // v47.1: the three canopy pieces extracted into a crown group (plant1's instance on the bookcase is unaffected — each parse has independent materials/geometry)
        const crown = new THREE.Group();
        crown.name = 'plant4-crown';
        const members: THREE.Object3D[] = [];
        root.traverse((c) => { const cm = c as THREE.Mesh; if (cm.isMesh && /core|leaves/.test(c.name)) members.push(c); });
        for (const c of members) {
          (c.parent as THREE.Object3D).remove(c);
          crown.add(c);
        }
        crown.position.set(0, 0, 0); // v47.1b: y zeroed — member nodes carry their own sphere-center y offsets, crown adding 0.162 would double-count (canopy lifts overall → top clipped in solo); x/z scaling about the central axis is independent of y
        crown.scale.set(0.6, 1, 0.6); // x/z narrowed → spherical clump becomes an upright shrub cluster (0.72 still roundish 0.86, 0.6 targets width-height ratio ~0.55; gemini v47.1a judged "narrow tall egg/cone shape" ✓)
        root.add(crown);
        // Leaf colors deepened (lo ×0.64 / hi ×0.72, keeping matte; after v47.1a's first round ×0.8/×0.85 gemini still judged "pale gray-green" → deepened again)
        crown.traverse((c) => {
          const m = c as THREE.Mesh;
          if (!m.isMesh || !m.material) return;
          for (const mat of Array.isArray(m.material) ? m.material : [m.material]) {
            const std = mat as THREE.MeshStandardMaterial;
            if (std.color) std.color.multiplyScalar(/leaves_lo$/.test(c.name) ? 0.64 : 0.72);
          }
        });
        plant4.add(root);
      }, (e) => console.error('plant4 GLB load fail', e));
    }
    plant4.position.set(2.7525, T_FLOOR + 0.45 * 1.3, -3.4); // v51.5 (put the plant at the exact center): x/z = cabinet center (2.7525,−3.4) (old z −3.5 was slightly rearward, now corrected), base follows the new counter height 0.585
    plant4.scale.set(2.38, 2.38, 2.38); // v47.2: 1.98×1.2 → total height 0.62 (the original eye judgment: 20% bigger again)
    house.add(plant4);

    // ── Blender-track greenery 3 (v42.4: plant3 broad leaves in terracotta pot, left-middle of the bookcase's second shelf, target render ③) ──
    // Generated by gen_plant3.py: terracotta truncated-cone plain pot + dark brown soil surface + 12 wide oval thin leaf blades (outer 7 pressed low and fanned open + middle 3 + inner 2
    // upright, two green layers), metric 1:1 (total height ~0.27m: pot 0.145 + leaf mound 0.13, canopy width ~0.31)
    const plant3 = new THREE.Group();
    plant3.name = 'plant3';
    {
      parseGlb(BLENDER_ASSETS['Plant3'], (root) => {
        root.traverse((c) => {
          const m = c as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = true; m.receiveShadow = true;
        });
        plant3.add(root);
      }, (e) => console.error('plant3 GLB load fail', e));
    }
    // Placement: L2 board surface local y 0.495 → world T_FLOOR+0.915 (clear height between shelves 0.53, plant 0.41 ✓ doesn't touch the upper board);
    // v42.4b target-image check: pot at 70-75% of shelf width (leaning right) → world x −1.89 (left edge −3.977 + 0.72×2.9);
    // depth mid-to-rear, a short gap from the front edge (z −3.371, 0.30 from the front edge −3.067)
    plant3.position.set(-1.89, T_FLOOR + 0.915, -3.371);
    // ×1.5 (total height 0.27→0.41m, canopy width ~0.46 sits above the book height 0.29 on the same shelf, no conflict)
    plant3.scale.set(1.5, 1.5, 1.5);
    house.add(plant3);

    // ── Blender-track bamboo bookcase (v43.0: #10's form rebuilt, generated parametrically by gen_bookcase_bamboo.py) ──
    // GLB 1:1 metric (origin at bottom-face center of the base plate, Y-up height 3.3 / width x 1.5 / depth z 0.45, front facing +z so no rotation needed);
    // materials inside the GLB = bright golden warm wood (bamboo posts (0.80,0.64,0.35) / boards (0.74,0.57,0.31), roughness 1.0 matte red line).
    // Corner re-anchoring: left edge −3.977 (23mm from left wall, same as old version), rear edge −3.986 (14mm from back wall, same as old version) → front edge −3.536.
    // Collisions: Omen (tower at z −2.37) ~0.9m from the front edge ✓; desk2 (x 0.32) far ✓; plant landing points see below (top / second shelf).
    const bookcase = new THREE.Group();
    bookcase.name = 'bookcase';
    {
      parseGlb(BLENDER_ASSETS['BookcaseBamboo'], (root) => {
        root.traverse((c) => {
          const m = c as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = true; m.receiveShadow = true;
        });
        bookcase.add(root);
      }, (e) => console.error('bookcase GLB load fail', e));
      // Books (v43.0 rearranged per the reference image: airy spacing + horizontal stacks + varied heights): 4 shelf boards top y 0.02/0.84/1.66/2.48
      // (the top layer 3.30 is reserved for the two potted plants, no books); local coords = world size (no group scaling). Books face the open front edge,
      // ~10cm from the front edge (front edge +0.275 → book front ~+0.17); avoiding the four corner posts (|x|≤0.55, posts ±0.6415 ring bulge 0.0435)
      // v43.1 eye-judgment fixes: book proportions distorted (thin bars) → spine 0.05–0.09 / height 0.20–0.35 (normal book height-width ratio 4–6);
      // monotonous palette (red/green dominant) → expanded to 14 colors (gold/orange/navy/purple/sky blue/rose/cream/deep teal, roughness 1.0 matte unchanged)
      // v43.2 eye judgment "books 50% bigger": all book sizes ×1.5 (spine 0.075–0.135 / height 0.3–0.525 / depth 0.21–0.27; horizontal-stack length 0.42–0.51)
      const unitBox = new THREE.BoxGeometry(1, 1, 1);
      const bmats = [0x8a4a3a, 0x5a7a5a, 0x3a4a7a, 0x6a4a7a, 0xb58a3a, 0xc07038, 0x4a7a9a, 0xa05a6a, 0x3a7a72, 0x7a6a4e, 0x556070, 0x4e6a5e, 0xc9b48a, 0x704a4a]
        .map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 1.0 }));
      let seed = 20261031;
      const rand = () => {
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (seed >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const rr = (a: number, b: number) => a + rand() * (b - a);
      const addBook = (baseY: number, cx: number, cz: number, wL: number, hL: number, dL: number, tilt: number) => {
        const b = new THREE.Mesh(unitBox, bmats[Math.floor(rand() * bmats.length)]);
        b.scale.set(wL, hL, dL); // x thickness / y height / z depth
        b.position.set(cx, baseY + hL / 2, cz);
        b.rotation.y = tilt;
        b.castShadow = true;
        b.receiveShadow = true;
        bookcase.add(b);
      };
      const BC_SHELF_Y = [0.02, 0.84, 1.66, 2.48];
      BC_SHELF_Y.forEach((shelfY, si) => {
        const cz = 0.07;   // v43.2: front edge +0.30 (D 0.60), book front edge ~+0.20, leaving ~10cm
        let x = -0.55;
        let guard = 0;
        while (x < 0.5 && guard++ < 40) {
          // L2 (si 1) yields space to plant3's broad-leaf terracotta pot: local x [0.08,0.56] (world −3.13..−2.67, canopy ±0.23)
          if (si === 1 && x < 0.56 && x + 0.5 > 0.08) { x = 0.56; continue; }
          const rem = 0.55 - x;
          if (rem < 0.2) break;
          if (rand() < 0.3 && rem > 0.55) {
            if (rand() < 0.4) { x += rr(0.08, 0.18); continue; } // leave empty (airy rhythm)
            const n = 2 + Math.floor(rand() * 2); // horizontal stack of 2–3 books
            let by = shelfY;
            for (let k = 0; k < n; k++) {
              const hL = rr(0.045, 0.0675); // v43.2: laid-flat book thickness ×1.5
              addBook(by, x + 0.31, cz, rr(0.42, 0.51) * 1.3, hL, rr(0.21, 0.27), rr(-0.04, 0.04)); // v50.8: book width +30% (length 0.55–0.66); v43.2: ×1.5
              by += hL;
            }
            x += 0.676; // v50.8: 0.52×1.3 (even length of the new horizontal stacks)
            continue;
          }
          const n = 2 + Math.floor(rand() * 3); // upright row of 2–4 books
          for (let k = 0; k < n; k++) {
            if (x >= 0.5) break;
            const wL = rr(0.075, 0.135) * 1.3; // v50.8: book width +30% (0.098–0.176); v43.2: ×1.5
            addBook(shelfY, x + wL / 2, cz + rr(-0.01, 0.01), wL, rr(0.3, 0.525), rr(0.21, 0.27), rr(-0.05, 0.05)); // v43.2: height 0.3–0.525 (within the 0.80 clearance), depth ×1.5
            x += wL + rr(0, 0.006);
          }
          if (rand() < 0.5) x += rr(0.06, 0.14); // gap between groups (height variation emerges naturally from the random height ranges)
        }
      });
    }
    // Placement: left edge −3.977 / rear edge −3.986 (re-anchoring, see old-version comments); top = T_FLOOR+3.3 (plant baseline)
    // v43.1: D 0.45→0.55 (eye judgment "too flat") → v43.2 0.60 ("deepen further") → rear edge unmoved, front edge −3.386, group center z −3.686
    bookcase.position.set(-3.64, T_FLOOR, -1.75); // v50.10: the project owner "move toward the wall's middle by one body width" z −3.25→−1.75 (+1.5 = own width), width along z −2.5..−1.0; v50.8: ×1.2, deep back panel re-anchored x−4.0; v50.6: left wall, width along z −4..−2.5
    bookcase.rotation.y = Math.PI / 2; // v50.6: front (local +z) → world +x (facing room center); width local x → world −z
    bookcase.scale.set(1, 1, 1.2); // v50.8: the project owner "increase depth 20%" D 0.60→0.72 (local z; books/posts inherit, front −3.28)
    house.add(bookcase);

    // v43.0 plants re-anchored to the bamboo bookcase (top T_FLOOR+3.30, 19mm lower than the old 3.319; top board narrower W1.5, depth 0.45):
    // target-image arrangement kept — white pot spiky leaves at left 16%, gray pot spherical at right 70%, z ~0.2m from the front edge (−3.536) → −3.736
    plant1.position.set(-3.70, T_FLOOR + 3.3, -2.05);  // v50.10: follows bookcase +1.5; v50.8: depth ×1.2 re-anchored; v50.6: 70% end
    plant2.position.set(-3.70, T_FLOOR + 3.3, -1.24);  // v50.10: follows bookcase +1.5; v50.8: depth ×1.2; v50.6: 16% end
    // plant3: L2 board top y 0.84 (0.80 clearance fits the 0.41 plant ✓); shelf width 72% → world x −2.897; depth mid-to-rear z −3.81
    plant3.position.set(-3.69, T_FLOOR + 0.84, -2.08); // v50.10: follows bookcase +1.5; v50.8: depth ×1.2 re-anchored; canopy doesn't penetrate the wall

    // ---- v55.7 Kraken (sea-surface ambient animation, the project owner 11-06): the hand sketch notes/l3-ref-kraken-sketch.jpg is the form authority ----
    // Black body + glowing light-blue angled eyes + purple horns (right = large crescent curve / left = short broken horn) + 6 tentacles (right 4 stretched · left 2 curled, suckers in a single inner row, base → tip tapering).
    // One cycle every 45s: emerge 5s (smoothstep) → out of water, flailing tentacles 10s → sink back 5s → underwater 25s. Spec baseline values, revised after sign-off.
    // Tentacles = follow-the-leader chain (7 segments each): shared unit cylinder geometry + per-frame quaternion recompute, zero per-frame geometry allocation (no pressure at TV 24fps).
    const WATER_Y = -0.2; // v53.9 sea level (base −0.4..0 half-submerged = floating-platform look); shared with kraken, declaration hoisted here (sea-texture section no longer re-declares it)
    const KX = -5.2, KZ = 3.8; // outside the base at front-left (v55.7b moved right 1m: −6.2→−5.2; after base×0.81 x/z ±3.65; doesn't overlap the small boat on the right at x 5.7..8.3)
    const K_HEAD_R = 0.42; // head radius (bell shape scale y×1.25 → head height ≈0.53, W:H≈1:1.25 against the sketch)
    const K_UP_Y = WATER_Y + 0.8; // head center in emerged state (head top ~1.1m, horn tips ~1.65m above water)
    const K_DOWN_D = 2.6; // sink depth (head top submerged 0.7m below the surface; opaque water physically occludes = fully invisible)
    const kraken = new THREE.Group();
    kraken.name = 'kraken';
    const matKBody = new THREE.MeshStandardMaterial({ color: 0x12151c, roughness: 0.85, emissive: 0x0b1016, emissiveIntensity: 0.4 }); // black body (slight emissive keeps it discernible in night state)
    const matKHorn = new THREE.MeshStandardMaterial({ color: 0x7c4dcc, roughness: 0.8 }); // purple horns
    const matKEye = new THREE.MeshBasicMaterial({ color: 0x9fe8ff }); // glowing light blue (ignores lighting = self-luminous feel, bright in night state)
    const matKSuck = new THREE.MeshStandardMaterial({ color: 0x8a5cf0, roughness: 0.9 }); // purple suckers
    {
      const head = new THREE.Mesh(new THREE.SphereGeometry(K_HEAD_R, 20, 16), matKBody);
      head.scale.set(1, 1.25, 0.9); // bell shape: width slightly narrower than height
      head.castShadow = true;
      kraken.add(head);
      // Eyes: sharp angled "V" shape (outer corner high, inner corner low = fierce gaze), glowing light blue
      const eyeGeo = new THREE.SphereGeometry(0.075, 10, 8);
      const eyeL = new THREE.Mesh(eyeGeo, matKEye);
      eyeL.scale.set(1.4, 0.5, 0.55); eyeL.rotation.z = -0.3; eyeL.position.set(-0.155, 0.1, 0.36);
      const eyeR = new THREE.Mesh(eyeGeo, matKEye);
      eyeR.scale.set(1.4, 0.5, 0.55); eyeR.rotation.z = 0.3; eyeR.position.set(0.155, 0.1, 0.36);
      kraken.add(eyeL, eyeR);
      // Right large curved horn: 5 cone segments stacked along a quadratic Bezier (first slants up-right → curves broadly over the head's midline pointing up-left = crescent/scythe shape; seams = the sketch's segmented band lines; tapering tip 0.075→0.012)
      {
        const aH = new THREE.Vector3(0.16, 0.40, 0), cH = new THREE.Vector3(0.52, 0.78, 0), bH = new THREE.Vector3(-0.12, 1.02, 0);
        const qbez = (t: number, o: THREE.Vector3) => o.copy(aH).multiplyScalar((1 - t) * (1 - t)).addScaledVector(cH, 2 * (1 - t) * t).addScaledVector(bH, t * t);
        const p0 = new THREE.Vector3(), p1 = new THREE.Vector3(), d = new THREE.Vector3(), YU = new THREE.Vector3(0, 1, 0);
        const NSEG = 5;
        for (let i = 0; i < NSEG; i++) {
          qbez(i / NSEG, p0); qbez((i + 1) / NSEG, p1);
          const r0 = 0.075 + (0.012 - 0.075) * (i / NSEG), r1 = 0.075 + (0.012 - 0.075) * ((i + 1) / NSEG);
          const seg = new THREE.Mesh(new THREE.CylinderGeometry(r1, r0, p0.distanceTo(p1) + 0.015, 8), matKHorn);
          seg.position.copy(p0).add(p1).multiplyScalar(0.5);
          seg.quaternion.setFromUnitVectors(YU, d.copy(p1).sub(p0).normalize());
          seg.castShadow = true;
          kraken.add(seg);
        }
      }
      // Left short broken horn: flat-topped short cylinder (cut face) + 3 jagged spikes (broken stub)
      {
        const stub = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.07, 0.2, 8), matKHorn);
        stub.position.set(-0.18, 0.48, 0); stub.rotation.z = 0.5; stub.rotation.x = 0.1; stub.castShadow = true;
        kraken.add(stub);
        for (let i = 0; i < 3; i++) {
          const spike = new THREE.Mesh(new THREE.ConeGeometry(0.018, 0.07, 5), matKHorn);
          const a = i * 2.1;
          spike.position.set(-0.2 + Math.cos(a) * 0.03, 0.59, Math.sin(a) * 0.03);
          spike.rotation.set(Math.sin(a) * 0.5, 0, 0.5 + Math.cos(a) * 0.4);
          kraken.add(spike);
        }
      }
    }
    // Tentacle configuration (head-local coords; sketch: left 2 "curled" s=1 alternating bend directions forming an S / right 4 "stretched" s=0 same-direction curling into C/U)
    type KTent = { base: THREE.Vector3; dir: THREE.Vector3; suckDir: THREE.Vector3; curl: number; s: number; ph: number; lenK: number };
    const tentCfg: KTent[] = ([
      [-0.30, -0.30, 0.05, -0.5, -0.75, 0.25, 0.55, 1, 0.0, 1.0],
      [-0.34, -0.10, -0.15, -0.7, -0.55, -0.35, 0.45, 1, 1.3, 0.95],
      [0.30, -0.02, 0.10, 0.75, 0.40, 0.25, 0.30, 0, 2.1, 1.15], // upper-right large C arch (starts upward)
      [0.34, 0.08, -0.15, 0.8, 0.55, -0.3, 0.48, 0, 3.0, 1.0],  // right mid-upper U curl
      [0.34, -0.22, 0.15, 0.85, -0.35, 0.3, 0.40, 0, 4.2, 1.0], // right mid-lower lateral spread
      [0.30, -0.42, -0.05, 0.9, -0.5, -0.25, 0.32, 0, 5.1, 1.25], // lower-right longest and flattest
    ] as const).map((c) => ({
      base: new THREE.Vector3(c[0], c[1], c[2]),
      dir: new THREE.Vector3(c[3], c[4], c[5]).normalize(),
      suckDir: new THREE.Vector3(-c[0], 0, -c[2]).normalize(), // sucker face points inward (toward the head axis)
      curl: c[6], s: c[7], ph: c[8], lenK: c[9],
    }));
    const SEG_LEN = [0.24, 0.225, 0.21, 0.195, 0.18, 0.16, 0.14]; // 7 segments total ≈1.25m ≈ 1.8× head height (sketch gauge)
    // v55.8 T08 tentacle slimming + segment overlap + tapered tip + two-layer material (only init params/geometry/material changed, updateKraken chain logic zero changes)
    // Chose:
    //  ① Slimming: RAD[j] = 0.10 × (1.0→0.35 linear per segment); the old sequence 0.10→0.045 (tip/root 0.45) was too blunt → tip/root 0.35.
    //  ② 30% overlap: chain step stays = SEG_LEN (pos += dir·len untouched in updateKraken); the shared unit tube's geometry height is made 1/0.7,
    //     so with scale.y=len the visible segment length = len/0.7 and segment spacing = 0.7× visible segment length; segment centers unchanged, each end extends 15% into its neighbor,
    //     bends no longer expose seams/bulges = removes the "sausage string". The tube itself gets a 0.88:1 slight taper (tip toward +Y = chain's forward direction), continuous slimming within segments too.
    //  ③ Tip segment: standalone ConeGeometry (not the shared cylinder), same height 1/0.7, scale convention consistent with the cylinders (base radius = RAD[6]).
    //  ④ Two-layer material: standalone matKTent, onBeforeCompile mixes color after normal_fragment_maps by view-space normal y
    //     (facing up 0x1a1626 / facing down 0x3b2a4a leaning purple, smoothstep ±0.3 transition). Pure shader constants, zero per-frame allocation.
    // Rejected:
    //  - Cylinder material array grouped by face: CylinderGeometry groups only side/top-cap/bottom-cap, no "upper half side / lower half side";
    //    custom grouping would also have to account for setFromUnitVectors' segment twist (local x/z orientation varies with dir) — up/down sides aren't fixed, can't be done correctly.
    //  - Purple thin cylinder on the underside: one extra mesh per segment, and it would need per-frame positioning inside updateKraken = changing animation code, violating "zero animation changes".
    // Assumptions: orthographic isometric camera with fixed depression angle, rotating only about Y → view-space y ≈ world up, the "up/down" reading holds for any static angle.
    //       three 0.158 MeshStandardMaterial fragment includes the normal_fragment_maps chunk and diffuseColor is used by lights only after it.
    // Invalidated if: a three upgrade changes chunk names/order (color mixing silently fails = degrades to single color 0x1a1626, no error); if the camera becomes a free high-depression view,
    //       "up/down" becomes "screen up/down" rather than world up/down; suckers still use matKSuck, oriented by cfg.suckDir, unrelated to this mixing.
    const RAD = [0, 1, 2, 3, 4, 5, 6].map((j) => 0.10 * (1.0 - 0.65 * (j / 6))); // 0.100→0.035 (1.0→0.35 linear)
    const SEG_OVL = 1 / 0.7; // visible segment length / chain step: segment spacing = 0.7× segment length (30% overlap)
    const segGeo = new THREE.CylinderGeometry(0.88, 1, SEG_OVL, 7); // unit tube (radii = scale x/z, chain step = scale y; +Y end slightly tapered 0.88)
    const tipGeo = new THREE.ConeGeometry(1, SEG_OVL, 7); // dedicated cone for the tip segment (tip toward +Y = chain end; not part of the shared cylinder)
    const K_TENT_UP = new THREE.Color(0x1a1626), K_TENT_DN = new THREE.Color(0x3b2a4a);
    const matKTent = new THREE.MeshStandardMaterial({ color: 0x1a1626, roughness: 1.0, emissive: 0x0b1016, emissiveIntensity: 0.4 }); // tentacle two-layer (emissive same as black body, keeps discernible in night state)
    matKTent.onBeforeCompile = (sh) => {
      sh.uniforms.kTentUp = { value: K_TENT_UP };
      sh.uniforms.kTentDn = { value: K_TENT_DN };
      sh.fragmentShader = 'uniform vec3 kTentUp;\nuniform vec3 kTentDn;\n' + sh.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        '#include <normal_fragment_maps>\n\tdiffuseColor.rgb = mix( kTentDn, kTentUp, smoothstep( -0.3, 0.3, normal.y ) );'
      );
    };
    const suckGeo = new THREE.CylinderGeometry(1, 1, 1, 8); // unit sucker disc (axis Y)
    const Y_AXIS = new THREE.Vector3(0, 1, 0);
    const tentParts = tentCfg.map((cfg) => {
      const seg: THREE.Mesh[] = [];
      const suck: THREE.Mesh[] = [];
      for (let j = 0; j < SEG_LEN.length; j++) {
        const m = new THREE.Mesh(j === SEG_LEN.length - 1 ? tipGeo : segGeo, matKTent);
        m.castShadow = true;
        m.position.copy(cfg.base);
        kraken.add(m);
        seg.push(m);
        const s = new THREE.Mesh(suckGeo, matKSuck);
        kraken.add(s);
        suck.push(s);
      }
      return { seg, suck, cfg };
    });
    kraken.position.set(KX, K_UP_Y - K_DOWN_D, KZ); // initial = underwater
    kraken.rotation.y = Math.PI / 4; // head front (local +z) turned toward camera direction (1,0,1) — right horn / 4 tentacles land on the right of the frame (sketch orientation)
    scene.add(kraken);
    // Emergence wave ring: radial-gradient circular plane, fading in as the kraken emerges (same renderOrder 5 as wake)
    const splashCv = document.createElement('canvas');
    splashCv.width = 128; splashCv.height = 128;
    {
      const g = splashCv.getContext('2d')!;
      const grd = g.createRadialGradient(64, 64, 8, 64, 64, 64);
      grd.addColorStop(0, 'rgba(255,255,255,0.9)');
      grd.addColorStop(0.55, 'rgba(220,235,255,0.35)');
      grd.addColorStop(1, 'rgba(220,235,255,0)');
      g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
    }
    const splash = new THREE.Mesh(
      new THREE.CircleGeometry(1.6, 32),
      new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(splashCv), transparent: true, opacity: 0, depthWrite: false })
    );
    splash.rotation.x = -Math.PI / 2;
    splash.position.set(KX, WATER_Y + 0.015, KZ);
    splash.renderOrder = 5;
    scene.add(splash);
    /* v55.8 T11 night glow: splash is the only glow plane under the kraken's body (no standalone glow object inside the kraken section; that white halo in the night baseline is it).
     * Chose: day white → night bioluminescent cyan 0x2fd6c8, opacity night end = current value ×0.6; two Color constants prebuilt, tick does copy().lerp() (zero allocation).
     * Why: the texture is a white radial gradient; multiplying material.color dyes it wholesale — no need to bake a second cyan texture or a second material.
     * Rejected: dual-material crossfade (one extra draw call, and the intermediate color's saturation collapses when the two layers overlap).
     * Assumption: kDnN is written by tick's day-night block (updateKraken is called before dnN is computed → 1-frame lag, no difference under dn-frozen screenshots). */
    const kGlowDay = new THREE.Color(0xffffff), kGlowNight = new THREE.Color(0x2fd6c8);
    let kDnN = 0;
    /* v55.8 T11 ripple rings ×2: independently pre-baked white ring texture (inner/outer feathering, ring peak at radius 0.78) + AdditiveBlending.
     * Chose: two rings share one texture / one geometry, each holding its own material (opacity independent); only scale/opacity change per frame.
     * Beat: RING_T=5s driven by the same 45s phase ct (45/5=9 divides evenly → no jump at cycle boundaries; 10s out-of-water hold = 2 beats),
     *   second ring phase +0.5 (offset half a beat); scale 0.6→1.8, opacity 0.6→0, overall ×rise (underwater = 0 → invisible).
     * Why tied to ct rather than an independent clock: under ?kr=N freeze the rings freeze too → screenshot determinism (acceptance polar_rings depends on it).
     * Rejected: reusing the splash texture (solid radial gradient, can't read as a "ring"); shader animation (TV Ch56 risk + beyond the red line of only changing transform/opacity).
     * renderOrder 7 > waterline disc 6: rings draw above the disc (surface effects on the "water surface"); depthTest kept → the emerged part of the body still occludes ring segments behind it. */
    const RING_T = 5;
    const ringCv = document.createElement('canvas');
    ringCv.width = 128; ringCv.height = 128;
    {
      const g = ringCv.getContext('2d')!;
      const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
      grd.addColorStop(0, 'rgba(255,255,255,0)');
      grd.addColorStop(0.6, 'rgba(255,255,255,0)');
      grd.addColorStop(0.78, 'rgba(255,255,255,1)');
      grd.addColorStop(0.94, 'rgba(255,255,255,0)');
      grd.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
    }
    const ringTex = new THREE.CanvasTexture(ringCv);
    const ringGeo = new THREE.CircleGeometry(1.2, 48);
    const kRings = [0, 1].map(() => {
      const r = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ map: ringTex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending }));
      r.rotation.x = -Math.PI / 2;
      r.position.set(KX, WATER_Y + 0.025, KZ);
      r.renderOrder = 7;
      r.visible = false;
      scene.add(r);
      return r;
    });
    /* v55.8 T11 waterline disc: sea-colored semi-transparent (opacity 0.5) feathered disc fixed at water height, following kraken x/z (kraken doesn't translate, so static placement suffices).
     * Chose: depthTest=false + renderOrder 6 (transparent pass later than opaque kraken) — a horizontal disc, under isometric top-down view, is geometrically always "behind/below" the emerged body,
     *   with depth test on it covers nothing; with depth test off, the disc's on-screen ellipse (radius 0.85m → top edge roughly at ~1/3 below head center) lays a sea-colored layer over the body's lower section = waterline.
     * Colors: measured day/night sea-surface pixels (baseline kraken-day/night screenshots at (200,560)) → MeshBasicMaterial ignores lighting, lerps by dnN (zero allocation).
     * Rejected: vertical/cone "water curtain" mesh (spec specifies the y=WATER_Y plane); opaque disc (hard cut edge, day-night color difference would give it away).
     * Invalidated if: kraken moves to a position where the disc may overlap base/other objects on screen — depthTest=false would lay the disc over those objects; needs reverting to the depth-test scheme.
     * Doesn't follow kraken's sink/rise; opacity ×rise → fully transparent in underwater state and visible=false. */
    const kWaterDay = new THREE.Color(0x295b9d), kWaterNight = new THREE.Color(0x0d2440);
    const wlCv = document.createElement('canvas');
    wlCv.width = 64; wlCv.height = 64;
    {
      const g = wlCv.getContext('2d')!;
      const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
      grd.addColorStop(0, 'rgba(255,255,255,1)');
      grd.addColorStop(0.6, 'rgba(255,255,255,1)');
      grd.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = grd; g.fillRect(0, 0, 64, 64);
    }
    const waterline = new THREE.Mesh(
      new THREE.CircleGeometry(0.85, 40),
      new THREE.MeshBasicMaterial({ color: kWaterDay.clone(), map: new THREE.CanvasTexture(wlCv), transparent: true, opacity: 0, depthWrite: false, depthTest: false })
    );
    waterline.rotation.x = -Math.PI / 2;
    waterline.position.set(KX, WATER_Y + 0.02, KZ);
    waterline.renderOrder = 6;
    waterline.visible = false;
    scene.add(waterline);
    // Cycle driver (called every frame in tick): emerge/out-of-water/sink phases + tentacle flailing (wave amplitude amplifies toward the tips, overall ∝ rise = zero underwater)
    const kTmpA = new THREE.Vector3(), kTmpB = new THREE.Vector3();
    const kQ = new THREE.Quaternion(), kAxis1 = new THREE.Vector3(), kAxis2 = new THREE.Vector3();
    const updateKraken = (now: number) => {
      const tSec = now / 1000;
      // ?kr=N freezes the phase (controlled screenshots); solo=kraken forces the emerged state (deterministic close-up)
      const ct = Number.isFinite(dbgKraken) ? dbgKraken : solo === 'kraken' ? 8 : tSec % 45;
      const smooth = (u: number) => u * u * (3 - 2 * u);
      let rise = 0;
      if (ct < 5) rise = smooth(ct / 5);
      else if (ct < 15) rise = 1;
      else if (ct < 20) rise = 1 - smooth((ct - 15) / 5);
      kraken.position.y = K_UP_Y - (1 - rise) * K_DOWN_D;
      kraken.rotation.y = Math.PI / 4 + 0.06 * Math.sin(tSec * 0.5) * rise; // slow head sway when emerged
      splash.material.opacity = 0.4 * rise * rise * (1 - 0.4 * kDnN); // v55.8 T11: night end = current value ×0.6
      splash.material.color.copy(kGlowDay).lerp(kGlowNight, kDnN); // v55.8 T11: white → bioluminescent cyan
      const sc = 0.55 + 0.45 * rise;
      splash.scale.set(sc, sc, 1);
      // v55.8 T11 ripple rings + waterline disc (rationale in the construction block comments): only visible/scale/opacity/color change, zero allocation
      const fxOn = rise > 0.001 && kraken.visible; // also hidden underwater / when solo hides the kraken
      for (let i = 0; i < 2; i++) {
        const r = kRings[i];
        const p = (ct / RING_T + i * 0.5) % 1;
        const rs = 0.6 + 1.2 * p;
        r.visible = fxOn;
        r.scale.set(rs, rs, 1);
        r.material.opacity = 0.6 * (1 - p) * rise;
      }
      waterline.visible = fxOn;
      waterline.material.opacity = 0.5 * rise;
      waterline.material.color.copy(kWaterDay).lerp(kWaterNight, kDnN);
      for (let i = 0; i < tentParts.length; i++) {
        const { seg, suck, cfg } = tentParts[i];
        const pos = kTmpA.copy(cfg.base);
        const dir = kTmpB.copy(cfg.dir);
        for (let j = 0; j < SEG_LEN.length; j++) {
          // Curl (s=1 alternates sign → S shape; otherwise constant sign → C/U arch) + flailing (two-axis sine out of phase, amplified toward the tips, ∝ rise)
          const bend = cfg.curl * (cfg.s && j > 0 ? (j % 2 === 0 ? 1 : -0.55) : 1);
          const wavA = 0.30 * rise * Math.sin(tSec * 2.1 + cfg.ph + j * 0.6);
          const wavB = 0.22 * rise * Math.sin(tSec * 1.7 + cfg.ph * 1.3 + j * 0.8 + 1.7);
          kAxis1.copy(Y_AXIS).cross(dir); // horizontal perpendicular axis (curl axis)
          kAxis1.lengthSq() > 1e-8 ? kAxis1.normalize() : kAxis1.set(1, 0, 0);
          kAxis2.crossVectors(dir, kAxis1);
          kQ.setFromAxisAngle(kAxis1, bend + wavA);
          dir.applyQuaternion(kQ);
          kQ.setFromAxisAngle(kAxis2, wavB);
          dir.applyQuaternion(kQ);
          const len = SEG_LEN[j] * cfg.lenK;
          const m = seg[j];
          m.position.copy(pos).addScaledVector(dir, len * 0.5);
          m.quaternion.setFromUnitVectors(Y_AXIS, dir);
          m.scale.set(RAD[j], len, RAD[j]);
          pos.addScaledVector(dir, len);
          // Suckers: single row along the inner side (toward the head axis), size tapers down with segment radius
          const su = suck[j];
          const sr = RAD[j] * 0.6;
          su.position.copy(m.position).addScaledVector(cfg.suckDir, RAD[j] * 0.85);
          su.quaternion.setFromUnitVectors(Y_AXIS, cfg.suckDir);
          su.scale.set(sr, sr * 0.4, sr);
        }
      }
    };

    // solo: ?solo=<object> hides all other objects (when reviewing an effect, show only one item at a time to avoid distraction)
    const solo = new URLSearchParams(window.location.search).get('solo');
    let soloAim: THREE.Vector3 | null = null;
    if (solo) {
      const objs: Record<string, THREE.Group> = { omen, nas, alienware: aw, printer, tab, whiteboard: wb, table1, nightstand, desk2, laptop2: l2, mouse, walllamp, bed, bookcase, plant1, plant2, plant3, plant4, lampA, lampB, carpet, dog, cat, lampcol, neon, kraken };
      for (const k in objs) objs[k].visible = k === solo;
      if (solo === 'alienware') {
        // solo review: rotate to the reference image's rear 3/4 view (shows the outer-side logo/A + rear light strip / honeycomb grille facing the viewer squarely)
        aw.rotation.y = -Math.PI * 0.75;
      }
      // solo close-up (v31.0: objects are too small at room scale for details to be readable → isometric camera re-aimed at the object + zoom 3.5,
      // used for desktop-browser review; the TV doesn't use the solo parameter, unaffected)
      const FOCUS: Record<string, [number, number, number]> = {
        omen: [-0.285, T_FLOOR + 1.95, 2.885], // v50.4i: Omen on the desk, aim point at tower center
        nas: [3.15, T_FLOOR + 0.5, 3.15],
        alienware: [0.3, T_FLOOR + 1.69, 1.35],
        printer: [3.15, T_FLOOR + NAS_H + 0.12, 3.15], // v53.6: fixed the stale aim point (old value −1.6,0.2 never updated after v33 moved it onto the NAS top, void)
        tab: [-3.60, T_FLOOR + 2.30, 2.3], // v53.7: cabinet moved away from the bookcase +0.30; v50.7: cabinet flush to wall + D0.85, aim point at cabinet center
        whiteboard: [-3.73, 4.85, 2.0],
        lampcol: [-3.85, T_FLOOR + 1.96, -3.85], // v51.10: column mid after ×2 (local 0.98×2=1.96); v51.9: #20 corner light-column
        neon: [-3.88, 5.42, -1.35], // v54.6g: z follows the whole plaque moving left −1.75→−1.35 (originally v54.6b x followed the plaque 0.12 off the wall)
        table1: [0.825, T_FLOOR + 0.75, 2.885],
        nightstand: [2.7525, T_FLOOR + 0.30, -3.4], // v51.5: after ×1.3 aim point at cabinet middle
        desk2: [-1.25, T_FLOOR + 0.36, -3.52], // v51.3: desk moved beside the bed
        laptop2: [-1.25, T_FLOOR + 0.9, -3.56], // v51.3: follows desk2 (aim point anchored at body center x)
        mouse: [-1.62, T_FLOOR + 0.74, -3.42], // v53.5: follows laptop2 straightened (aim point anchored at body center x)
        walllamp: [0.32, T_FLOOR + 1.30, -3.696], // shade center (v46.1: local 0.404 after ×2) // v46.0: #14 wall lamp, aim point at shade body center (~5cm off the wall)
        bed: [0.9, T_FLOOR + 0.72, -1.774], // v51.0: moved left 1.1 (headboard squarely facing window center); v50.9: group center after ×1.2
        bookcase: [-3.64, T_FLOOR + 1.65, -1.75], // v50.10: +1.5 toward the wall's middle
        plant1: [-3.70, T_FLOOR + 3.3 + 0.254, -2.05], // v50.10: follows bookcase
        plant2: [-3.70, T_FLOOR + 3.3 + 0.395, -1.24], // v50.10: follows bookcase
        plant3: [-3.69, T_FLOOR + 0.84 + 0.20, -2.08], // v50.10: follows bookcase
        plant4: [2.7525, T_FLOOR + 0.585 + 0.31, -3.4], // v51.5: follows cabinet center + new counter height (bounding-box center, total height 0.62/2)
        lampA: [-3.575, T_FLOOR + 0.255, 2.3], // v53.7: follows tab cabinet +0.30; v51.6: inside the tablet cabinet's bottom layer (whole-lamp midpoint 0.02+0.235)
        lampB: [1.95, T_FLOOR + 1.236 + 0.37, 2.1], // v50.12: back to the long-desk position (v50.5 value)
        carpet: [-1.04, T_FLOOR + 0.05, -0.2], // v55.8 T10: carpet moved to the central open space (aim point at carpet surface center)
        dog: [-1.2, T_FLOOR + 0.15, 0.0], // v55.8 T10: follows the dog's new position (aim point at torso middle)
        cat: [-0.285, T_FLOOR + 1.236 + OMEN_H + 0.33, 2.885], // v51.4: sitting on the Omen tower top (aim point at torso middle)
        kraken: [KX, K_UP_Y, KZ], // v55.7: emerged-state head center (world coordinates — kraken lives in scene, not house; applySoloAim skips localToWorld for this key)
      };
      if (FOCUS[solo]) soloAim = new THREE.Vector3(FOCUS[solo][0], FOCUS[solo][1], FOCUS[solo][2]);
    }
    // v41.5 (lesson from the bookcase solo drifting out of frame): FOCUS is in house-local coordinates, the camera is in world coordinates — under
    // ?static=<angle> the house rotates about the origin (and is scaled ×0.9 overall), so aiming at corner objects with local coordinates must be off (static=45 sent the bookcase out the left edge).
    // Convert through house.matrixWorld to world coordinates before aiming (called after the static angle is frozen, see below).
    const applySoloAim = () => {
      if (!soloAim) return;
      house.updateMatrixWorld(true);
      const fc = solo === 'kraken' ? soloAim.clone() : house.localToWorld(soloAim.clone()); // v55.7: kraken is in world coordinates (not inside the house group), no house transform
      camera.position.copy(fc).addScaledVector(camDir, 40);
      camera.lookAt(fc);
      const zoom = solo === 'kraken' ? 4.2 : solo === 'bookcase' ? 2.6 : solo === 'plant1' ? 19 : solo === 'plant2' ? 12 : solo === 'plant3' ? 24 : solo === 'plant4' ? 20 : solo === 'mouse' ? 55 : solo === 'walllamp' ? 10 : solo === 'lampA' ? 24 : solo === 'lampB' ? 12 : solo === 'carpet' ? 8 : solo === 'dog' ? 12 : solo === 'cat' ? 21 : solo === 'lampcol' ? 2.5 : solo === 'neon' ? 6 : 3.5; // v55.7: kraken emerged total height ~2m → 4.2 (view height 12.5/4.2≈3.0, ~65% of frame); v51.12: neon plaque ×2 width 3.2m → 6 (view width 22.2/6≈3.7m, plaque ~86% of frame width); v51.10: after ×2 total height ~3.9m → 2.5 (view height 12.5/2.5=5m, column ~78% of frame height); v51.9: 2.0m → 4.5 (~72%); v50.5: lampB after ×1.3 0.74m → 12 (view height 12.5/12≈1.04, ~65% of frame; 15 measured with base clipped at bottom edge); v50.1: dog zoom 6 gave only ~29% of frame height, too small → 12 (view height ~0.96m, ~55% of frame); v41.5: bookcase screen height ≈4.43 world units after +10%, zoom 3.5 exceeds the 900px frame (upper/lower book rows clipped) → 2.6 fits the whole thing in frame; v45.0: mouse small object 0.11m → 55 (view height 0.21, ~55% of frame); v46.0: walllamp with 0.9m glow → 10 (view height 1.15); v48.0: desk lamp ~0.4m → 26; v48.2: after enlargement A 0.47→24, B 0.57→20 (obj·zoom≈11–12 frame-share band); v49.0: carpet flat object 1.25×0.65 → 8 (judged by screen width, ~50% of frame width)
      // v42.3c: plant1 ×1.95 (0.51m) → 19 (~84%); plant2 ×2.73 (0.79m) → 12 (~83%)
      // v42.4: plant3 ×1.5 (0.41m) → 24 (~85%)
      camera.zoom = zoom;
      camera.updateProjectionMatrix();
    };
    // v21: window daylight (add a fill light outside the window, light shines in from outside the window + the room gets brighter)
    // A directional light "slanting in through the window": aimed from high outside toward the interior; the walls block the light, only the window opening admits it into the room → the floor before the window
    // catches a crisp window-shaped light patch (the frame / curtain box / curtain shadows outline its shape). Point lights were tried (intensity up to 60 all absorbed by walls + attenuation,
    // the patch smeared into a whole sheet by the projection) — a window-shaped patch needs near-parallel daylight. A directional single-sided shadow is cheap,
    // so it can stay enabled even at the TV tier (point lights' 6-face cube shadow are the flicker risk)
    const winDay = new THREE.DirectionalLight(0xdfeaff, 1.6); // v51.7: 3.2→1.6 (light coming in from the window again −50%); v24: 4→3.2 softer and dimmer
    winDay.position.set(WIN_CX, 9, -8); // above the window, outside
    winDay.target.position.set(WIN_CX, 1, 1); // front-lower inside the room (the patch falls on the floor before the window, slanted light band)
    winDay.castShadow = true;
    winDay.shadow.mapSize.set(isTV ? 512 : 1024, isTV ? 512 : 1024);
    winDay.shadow.radius = isTV ? 6 : 22; // v24: desktop 18→22, edge fade even gentler
    winDay.shadow.camera.left = -7;
    winDay.shadow.camera.right = 7;
    winDay.shadow.camera.top = 9;
    winDay.shadow.camera.bottom = -9;
    winDay.shadow.camera.near = 1;
    winDay.shadow.camera.far = 30;
    winDay.shadow.bias = -0.0004;
    house.add(winDay);
    house.add(winDay.target);
    // v21: light shaft (pseudo-volumetric light) — the slanted shaft from the window opening to the floor light band visualizes "shining in". 3 layers of additive translucent quads
    // (AdditiveBlending, depthWrite off to prevent occlusion artifacts), each layer opacity 0.09
    // overlapped to build a volumetric feel. Cross-section = (y,z) parallelogram: top edge = window opening (y 3.16~5.62 @z=-4), bottom edge =
    // where the light band lands on the floor (y=0.14, derived from the light direction (0,-0.664,0.747): z -0.6~2.16)
    const beamMat = new THREE.MeshBasicMaterial({
      color: 0xcfe9ff, transparent: true, opacity: 0.015, // v51.7: 0.03→0.015 follows the light halving (the 9 additive layers' total drops likewise); v24: 0.04→0.03 shaft one notch lighter
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
    });
    // v25: the shaft is narrowed to the visible glass opening between the two curtains (the part hidden by curtains should have no light passing through).
    // Left curtain right edge = 0.008 + 0.7/2 = 0.358, right curtain left edge = 1.8965 − 0.45/2 = 1.6715 (follows curtain width/position — don't hand-edit the scattered values)
    const BEAM_X0 = 0.008 + 0.7 / 2; // right edge of the left curtain
    const BEAM_X1 = 1.8965 - 0.45 / 2; // left edge of the right curtain
    for (let i = 0; i < 9; i++) { // v22: 9 layers + op 0.05; v23: op lowered again to 0.04 (lighter, more even, less banding)
      const bx = BEAM_X0 + (i * (BEAM_X1 - BEAM_X0)) / 8;
      const bg = new THREE.BufferGeometry();
      bg.setAttribute('position', new THREE.Float32BufferAttribute([
        bx, 3.16, -4.0,  bx, 5.62, -4.0,  bx, 0.14, 2.16,  bx, 0.14, -0.60,
      ], 3));
      bg.setIndex([0, 1, 2, 0, 2, 3]);
      const beam = new THREE.Mesh(bg, beamMat);
      beam.castShadow = false;
      beam.renderOrder = 10; // translucent drawn last
      house.add(beam);
    }

    // Shadow catcher plane: ShadowMaterial renders only shadows and stays fully transparent elsewhere (the CSS blue-gradient background shows through)
    const catcher = new THREE.Mesh(
      new THREE.PlaneGeometry(50, 50),
      new THREE.ShadowMaterial({ opacity: 0.4 }) // deepen received shadows, improve shadow readability
    );
    catcher.rotation.x = -Math.PI / 2;
    catcher.position.y = -T_BASE - 0.02;
    catcher.receiveShadow = true;
    scene.add(catcher);

    // ---- v53.9 sea surface (L1) + accents (L2) — the project owner 11-03 "house floating on the sea surface", zero modeling, pure textures ----
    // Water: 60×60 covering the whole orthographic frame (under frustumH 12.5 the visible ground range is about ±11; the ±30 edges fall out of frame, no seams).
    // y=WATER_Y(−0.2)= base half-submerged (base spans -0.4~0) → floating-platform look; the shadow-receiving layer is occluded by the water surface and kept as a fallback. The WATER_Y declaration was moved forward to the v55.7 kraken section (shared).
    const waterCv = document.createElement('canvas');
    waterCv.width = 1024; waterCv.height = 1024;
    {
      const wg = waterCv.getContext('2d')!;
      // v55.8 T06 daytime sea desaturated + darkened one notch: #17497c (S69% L29%) → #1b3c65 (S58% L25%). Baked into the canvas base color (the method specified by the task brief),
      // runtime material untouched; still clearly distinct from the night sea floor #0d2440 (the day/night crossfade chain is unaffected).
      wg.fillStyle = '#1b3c65'; wg.fillRect(0, 0, 1024, 1024);
      const wrnd = (s: number) => { const x = Math.sin(s * 12.9898) * 43758.5453; return x - Math.floor(x); };
      // v55.8 T06 deleted the 45 long-swell columns (the "vertical white light bars"): the old comment mislabeled the canvas (1,1) diagonal as "horizontal" on screen — under the orthographic isometric projection
      //   world (1,1,0) components give x−z=0 → vertical lines on screen (45 light vertical light columns, confirmed by the baseline eye check and PIL column variance).
      //   Chose deletion (explicitly ordered by the spec); rejected "lower alpha and keep" (α is already only 0.07–0.13; on a uniform deep base it still reads as light bars).
      //   300 small wave-crest arcs (v55.8 T06: 120→300, size ×0.4, stroke opacity −50%):
      //   r 12–50px→4.8–20px, lineWidth 2–3.5→1–1.75, α 0.04–0.09→0.02–0.045 (eye judgment "bullseye rings" → fine ripples).
      //   Count 120→300 is the density compensation paired with repeat 2.5× (see waterTex.repeat below): on-screen arc spacing ~98px,
      //   meeting the "texture main period ≤150px" acceptance (120 arcs @ repeat2.5 spacing ~158px would miss it slightly). The first 120 seed values are identical to the old version (pattern continuity).
      //   3×3 wrap-around redraw (crossing probability is low but nonzero for small r; one-time pre-bake, negligible cost).
      for (let i = 0; i < 300; i++) {
        const bx = wrnd(i * 1.7 + 40) * 1024, by = wrnd(i * 2.3 + 48) * 1024;
        const r = (12 + wrnd(i * 3.1 + 55) * 38) * 0.4;
        const a = (0.04 + wrnd(i * 4.7 + 61) * 0.05) * 0.5;
        wg.strokeStyle = 'rgba(255,255,255,' + a.toFixed(3) + ')';
        wg.lineWidth = 1 + wrnd(i * 5.3 + 67) * 0.75;
        for (const dx of [-1024, 0, 1024]) {
          for (const dy of [-1024, 0, 1024]) {
            wg.beginPath(); wg.arc(bx + dx, by + dy, r, Math.PI * 0.15, Math.PI * 0.85); wg.stroke();
          }
        }
      }
      // 25 soft glow patches (light-blue large ellipses, low alpha = diffuse sunlight)
      for (let i = 0; i < 25; i++) {
        const bx = wrnd(i * 7.7 + 41) * 1024, by = wrnd(i * 8.3 + 53) * 1024;
        const rx = 60 + wrnd(i * 9.1 + 61) * 80, ry = 8 + wrnd(i * 9.7 + 67) * 9;
        wg.fillStyle = 'rgba(140,190,230,0.06)';
        for (const dx of [0, 1024]) {
          wg.beginPath(); wg.ellipse(bx + dx, by, rx, ry, 0, 0, Math.PI * 2); wg.fill();
        }
      }
      // 25 soft light spots (light-blue large ellipses, low alpha = diffused sunlight)
      const glint = wg.createRadialGradient(512, 512, 0, 512, 512, 420);
      glint.addColorStop(0, 'rgba(130,180,225,0.12)');
      glint.addColorStop(1, 'rgba(130,180,225,0)');
      wg.fillStyle = glint; wg.fillRect(0, 0, 1024, 1024);
      // v55.8 T06 horizon fade moved out of the tile → an independent non-repeating overlay plane (see waterFade below).
      // Why: the fade band is a one-time far-corner band (px+py<651 = the top third of the frame, sky color); it is inherently non-periodic. This task requires repeat 2.5×
      //   (big-arc pattern ×0.4, main-period ≤150px acceptance); a tile containing the fade tiled periodically 2.5× produces multiple diagonal sky wedges (regression on screen).
      //   Rejected "keep it in the tile with repeat unchanged" (fails the main-period acceptance) and "tile with fade at repeat 2.5×" (wedge regression).
      //   Invalidation condition: if the water tile size/position changes later, waterFade's 60×60 geometry and gradient coordinates must be recomputed in sync.
    }
    const waterTex = new THREE.CanvasTexture(waterCv);
    waterTex.colorSpace = THREE.SRGBColorSpace;
    waterTex.wrapS = THREE.RepeatWrapping;
    waterTex.wrapT = THREE.RepeatWrapping;
    waterTex.repeat.set(2.5, 2.5); // v55.8 T06: the repeat corresponding to the big-arc pattern shrinking 0.4× (1/0.4) — tile world size 60→24, on-screen arcs smaller, density ×6.25
    const water = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60),
      new THREE.MeshStandardMaterial({ map: waterTex, roughness: 0.4, metalness: 0.1, shadowSide: THREE.BackSide })
    );
    water.rotation.x = -Math.PI / 2;
    water.position.y = WATER_Y;
    water.receiveShadow = true; // VSM house shadows fall on the water (the original shadow-receiving layer is occluded, harmlessly kept)
    // T18: r158 VSM also draws receiveShadow meshes into the shadow map (even when castShadow=false).
    // The sea surface facing the light self-occludes: winDay's frustum boundary at static=45 projects to x≈333.21, cutting across the bright ring and dragging a line downward.
    // Use back-face culling in the shadow pass only for the sea surface as seen from above the lights; the main pass stays front-facing / keeps receiving house shadows unchanged, frustum boundary not moved.
    scene.add(water);

    // v55.8 T06 horizon-fade overlay (moved out of the sea-surface tile; rationale in the pre-bake section above): geometry and gradient parameters reused byte-for-byte from the v53.9d calibration
    // (same 60×60 plane, same gradient line (409,410)→(306,307), stops 0/0.816→0.9/1→1) → the distant "sky band" looks identical to before the change.
    // StandardMaterial keeps the original tile's lit semantics (the old fade was part of the sea-surface StandardMaterial; the fully matte baseline uses roughness 1.0).
    // Non-periodic (default ClampToEdge, no repeat) → unaffected by the 150s drift (drift only moves waterTex.offset); y+2mm sits below the 4mm night-water layer, stacking order unchanged.
    const waterFadeCv = document.createElement('canvas');
    waterFadeCv.width = 1024; waterFadeCv.height = 1024;
    {
      const wf = waterFadeCv.getContext('2d')!;
      const fade = wf.createLinearGradient(409, 410, 306, 307);
      fade.addColorStop(0, 'rgba(47,79,146,0)');
      fade.addColorStop(0.816, 'rgba(47,79,146,0.9)');
      fade.addColorStop(1, 'rgba(47,79,146,1)');
      wf.fillStyle = fade; wf.fillRect(0, 0, 1024, 1024);
    }
    const waterFadeTex = new THREE.CanvasTexture(waterFadeCv);
    waterFadeTex.colorSpace = THREE.SRGBColorSpace;
    const waterFade = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60),
      new THREE.MeshStandardMaterial({ map: waterFadeTex, transparent: true, roughness: 1.0, metalness: 0 })
    );
    waterFade.rotation.x = -Math.PI / 2;
    waterFade.position.y = WATER_Y + 0.002;
    waterFade.receiveShadow = false; // the sky band is far from the shadow zone; shadows fall on the water surface itself (the original mesh)
    scene.add(waterFade);

    // v55.8 T06 static radial-gradient plane (sea light/dark transition, centered on the base at (0,0)): light 0x4f86c9 → deep 0x1d3a7a (hex specified by the spec).
    // Chose BasicMaterial = unlit: colors render exactly at the spec hex values; rejected StandardMaterial (day/night lighting modulation would drift the colors off the spec values,
    //   and the day/night difference is already carried by the opacity channel). Canvas pre-baked once with zero redraws (Ch56 compliant); the day/night depth difference only changes material.opacity
    //   (inside tick: day 0.75 → night 0.25, a scalar assignment per frame, zero allocation).
    // Size 26×26 (radius 13 world units) > half-screen width 11.1: the gradient's final α→0 segment completes inside the screen, no hard edge;
    //   y=WATER_Y+0.01 is the layer specified by the task brief (4mm above the night water surface → a slight color overlay in the night state, discernible under opacity 0.25 without overshadowing).
    const seaGradCv = document.createElement('canvas');
    seaGradCv.width = 1024; seaGradCv.height = 1024;
    {
      const sg = seaGradCv.getContext('2d')!;
      // Radius 1024px = 13 world units: the bright core covers the foam ring (r≈5–5.2) → turns deep around r~10.5 → α reaches zero at the edge
      const grad = sg.createRadialGradient(512, 512, 0, 512, 512, 512);
      grad.addColorStop(0.0, 'rgba(79,134,201,0.90)');
      grad.addColorStop(0.45, 'rgba(79,134,201,0.72)');
      grad.addColorStop(0.80, 'rgba(29,58,122,0.55)');
      grad.addColorStop(1.0, 'rgba(29,58,122,0)');
      sg.fillStyle = grad; sg.fillRect(0, 0, 1024, 1024);
    }
    const seaGradTex = new THREE.CanvasTexture(seaGradCv);
    seaGradTex.colorSpace = THREE.SRGBColorSpace;
    const seaGradMat = new THREE.MeshBasicMaterial({ map: seaGradTex, transparent: true, opacity: 0.75, depthWrite: false });
    const seaGrad = new THREE.Mesh(new THREE.PlaneGeometry(26, 26), seaGradMat);
    seaGrad.rotation.x = -Math.PI / 2;
    seaGrad.position.set(0, WATER_Y + 0.01, 0); // task brief: sea plane slightly above the water surface, +0.01, centered on the base
    seaGrad.renderOrder = 2; // above the night water surface's renderOrder 1 (overlay color on top in the night state)
    scene.add(seaGrad);

    // ── v55.8 T09: window light pool 2×2 pane redraw (floor + bed surface, one decal each; warm-day / cold-night dual materials) ──
    // Chose: pre-bake one 256² white alpha-mask CanvasTexture — a 2×2-pane parallelogram (cross seam 22px ≈ the projected window mullion),
    //   edge feathering via shadowBlur 8px (shape drawn off-canvas at −1024px, shadowOffsetX +1024 → only the blurred shadow lands inside the canvas);
    //   two MeshBasicMaterials share that mask: day 0xfff1d0 / night 0x9fc4ff (color via material.color multiplied onto the white mask);
    //   two planes (floor 1.5×2.2 @ (0.9,1.2) in front of the bed; bed surface 1.3×1.0 @ foot blanket z −0.5) × day/night = 4 meshes, 1 shared geometry;
    //   inside tick only opacity is written (day 0.35·(1−dnN), night 0.18·dnN) + visible toggles, zero per-frame allocation.
    // Why: the old 20×14 radial ellipse neither reads as a "window" (no panes), and at y=0.035 it sat below the floor top T_FLOOR=0.14 → depth-occluded by the floor,
    //   actually invisible; the pane cross is the most direct reading of "light coming in through the window". The parallelogram's long axis runs along +z = the winDay / light-shaft projection direction
    //   (0,−0.664,0.747) (back-wall window → toward the room's front-lower side); the window-side (−z, canvas top) edge is sheared 36px relative to the far end
    //   = assumes the sun azimuth is slightly biased toward −x (about 7°), so the oblique incidence reads even under the orthographic isometric view rather than as a square rectangle.
    //   shadowBlur is a Ch56-safe 2D-canvas capability (ctx.filter is unreliable in Ch56 — rejected).
    // Rejected: a real spot cookie / projected shadow map (three 0.158 SpotLight.map needs the shadow chain, too expensive for the TV tier);
    //   per-frame color lerp on a single material (the task brief requires dual materials switching opacity only); cutting a notch for the foot board on the bed-surface decal (depthTest occludes automatically).
    // Assumptions: the floor top is y=T_FLOOR; the bed surface height is obtained by a one-time vertical ray into the bed group at build time (the blanket surface has wrinkle perturbations, not hardcoded),
    //   hit point taken +0.012 (blanket surface variation >0.002, too close would z-fight); fallback on miss: T_FLOOR+0.48.
    // Invalidated if: bed moved/scaled → the bed decal z must sync (the ray follows height automatically, not xz); mullion/window opening resized → cross seam width and shear must be rechecked;
    //   winFill/winDay projection direction gains an x component → the shear direction must flip accordingly.
    const winPoolCv = document.createElement('canvas');
    winPoolCv.width = 256; winPoolCv.height = 256;
    {
      const wp = winPoolCv.getContext('2d')!;
      const OFF = 1024; // shape drawn off-canvas, only the shadowBlur blurred shadow remains = 8px feathered edge
      const PAD = 18, SHEAR = 36, GAP = 22;
      const W = 256 - 2 * PAD - SHEAR; // single-row width (before the shear)
      const H = 256 - 2 * PAD;
      const cx0 = PAD + W / 2, cy0 = PAD + H / 2; // center lines of the cross seam
      wp.shadowColor = 'rgba(255,255,255,1)';
      wp.shadowBlur = 8;
      wp.shadowOffsetX = OFF;
      wp.fillStyle = '#fff';
      // Parallelogram shear: the higher y is, the more x shrinks — x = x + SHEAR·(1 − y/256) (canvas top = window side = −z, offset toward +x)
      const pane = (x0: number, y0: number, x1: number, y1: number) => {
        const sh = (y: number) => SHEAR * (1 - y / 256) - OFF;
        wp.beginPath();
        wp.moveTo(x0 + sh(y0), y0); wp.lineTo(x1 + sh(y0), y0);
        wp.lineTo(x1 + sh(y1), y1); wp.lineTo(x0 + sh(y1), y1);
        wp.closePath(); wp.fill();
      };
      pane(PAD, PAD, cx0 - GAP / 2, cy0 - GAP / 2);
      pane(cx0 + GAP / 2, PAD, PAD + W, cy0 - GAP / 2);
      pane(PAD, cy0 + GAP / 2, cx0 - GAP / 2, PAD + H);
      pane(cx0 + GAP / 2, cy0 + GAP / 2, PAD + W, PAD + H);
    }
    const winPoolTex = new THREE.CanvasTexture(winPoolCv);
    const winPoolMatD = new THREE.MeshBasicMaterial({ color: 0xfff1d0, map: winPoolTex, transparent: true, opacity: 0.35, depthWrite: false });
    const winPoolMatN = new THREE.MeshBasicMaterial({ color: 0x9fc4ff, map: winPoolTex, transparent: true, opacity: 0, depthWrite: false });
    const winPoolGeo = new THREE.PlaneGeometry(1, 1);
      // One parallelogram pane: left edge x at row y = x + SHEAR·(1 − y/256) (canvas top = window side = −z, offset toward +x)
    let bedPoolY = T_FLOOR + 0.48;
    {
      house.updateMatrixWorld(true);
      const o = house.localToWorld(new THREE.Vector3(0.9, 3, -0.5));
      const d = house.localToWorld(new THREE.Vector3(0.9, 2, -0.5)).sub(o).normalize();
      const hit = new THREE.Raycaster(o, d).intersectObject(bed, true)[0];
      if (hit) bedPoolY = house.worldToLocal(hit.point.clone()).y + 0.012;
    }
    const winPools: THREE.Mesh[] = [];
    const addWinPool = (mat: THREE.Material, w: number, l: number, x: number, y: number, z: number) => {
      const m = new THREE.Mesh(winPoolGeo, mat);
      m.scale.set(w, l, 1);
      m.rotation.x = -Math.PI / 2; // plane +y → world −z (canvas top = window side)
      m.position.set(x, y, z);
      m.renderOrder = 2;
      house.add(m);
      winPools.push(m);
    };
    // v55.8 T16 (OPEN-ITEM #16): the floor decal was removed per the original R2 adjudication (originally 1.5×2.2 @ (0.9,T_FLOOR+0.003,1.2), day/night two meshes) —
    //   the window light's cast ray is blocked by the bed footboard + long desk, so the floor decal should not exist anyway; at night it left a shapeless cold gray block in front of the bed foot and worsened the warm-pool fadeout. The bed-surface decal replaces it.
    addWinPool(winPoolMatD, 1.3, 1.0, 0.9, bedPoolY, -0.5); // [0] bed surface, day
    addWinPool(winPoolMatN, 1.3, 1.0, 0.9, bedPoolY, -0.5); // [1] bed surface, night

    // ── v55.8 T03: contact AO decals (footing dark edges) ──
    // Chose: pre-bake one 128² radial-gradient CanvasTexture (center black alpha 0.5 → edge 0, (1−r²) parabolic falloff, 25 stops approximation)
    //   + one shared MeshBasicMaterial (NormalBlending + depthWrite:false) + one shared PlaneGeometry(1,1)
    //   → 11 decals: floor contact ×8 (size = footprint×1.2, raised 0.002 to avoid z-fight) + wall-base vertical gradient strips ×3 (width 0.25, same texture stretched flat);
    // Why: soft shadows (VSM radius) can't read "darker at contact" on the fully-matte baseline (roughness 1.0); decal AO bakes once with zero per-frame cost,
    //   Ch56-safe (CanvasTexture precedents: winPool/nasGlow/fan); the (1−r²) derivative →0 at r→1 = no hard ring at the edge (acceptance visual check);
    // Rejected: per-object materials (same texture → sharing saves 10 state switches); post-processing SSAO (red line: EffectComposer forbidden);
    //   per-frame opacity modulated by day/night (acceptance is static screenshots — no benefit and one more per-frame write);
    // Assumptions: footprints taken from each object's current-code anchors (the positions in the task brief are stale values, verified one by one via grep); Omen sits on desk-1's tabletop (v50.4i)
    //   → its decal goes on the tabletop (y=T_FLOOR+1.236+0.002), not the floor; decal corners extending past walls are auto-occluded by depthTest (bed/desk-2/bookcase wall sides);
    // Invalidated if: when an object moves, its decal position/size must be updated in sync (each decal's comment marks the anchor line number); if floor/wall geometry changes, recheck the 0.002 raise amount.
    const aoCv = document.createElement('canvas');
    aoCv.width = 128; aoCv.height = 128;
    {
      const ag = aoCv.getContext('2d')!;
      const grad = ag.createRadialGradient(64, 64, 0, 64, 64, 64);
      for (let i = 0; i <= 24; i++) { // 25 stops approximating the (1−r²) parabola (linear stops falloff too steep mid-range, floor halos would read as rings)
        const r = i / 24;
        grad.addColorStop(r, 'rgba(0,0,0,' + (0.5 * (1 - r * r)).toFixed(3) + ')');
      }
      ag.fillStyle = grad;
      ag.fillRect(0, 0, 128, 128);
    }
    const aoTex = new THREE.CanvasTexture(aoCv);
    const aoMat = new THREE.MeshBasicMaterial({ map: aoTex, transparent: true, depthWrite: false, blending: THREE.NormalBlending });
    const aoGeo = new THREE.PlaneGeometry(1, 1);
    // face: floor = facing up (rotX −90°); wallz = facing +z (inner face of the back wall); wallx = facing +x (inner face of the left wall)
    const addAoDecal = (w: number, h: number, x: number, y: number, z: number, face: 'floor' | 'wallz' | 'wallx') => {
      const m = new THREE.Mesh(aoGeo, aoMat);
      m.scale.set(w, h, 1);
      if (face === 'floor') m.rotation.x = -Math.PI / 2;
      else if (face === 'wallx') m.rotation.y = Math.PI / 2;
      m.position.set(x, y, z);
      m.renderOrder = 3; // later than winPool(2); same-color NormalBlending composition is commutative, the order only de-jitters sorting
      house.add(m);
      return m;
    };
    // Floor contact ×8 (raised 0.002, same convention as the existing glow decals' 0.004–0.006); size = footprint × 1.2 (halo extends 10% outward)
    addAoDecal(3.20, 5.15, 0.9, T_FLOOR + 0.002, -1.774, 'floor');        // bed (2.67×4.29, anchor L1845)
    addAoDecal(3.72, 2.44, 0.825, T_FLOOR + 0.002, 2.885, 'floor');       // desk-1/table1 (3.10×2.03, anchor L1141)
    addAoDecal(1.73, 1.15, -1.25, T_FLOOR + 0.002, -3.52, 'floor');       // desk-2 (1.44×0.96, anchor L1187)
    addAoDecal(0.86, 1.80, -3.64, T_FLOOR + 0.002, -1.75, 'floor');       // bookcase (0.72×1.5, anchor L2037)
    addAoDecal(0.94, 1.50, -0.285, T_FLOOR + 1.236 + 0.002, 2.885, 'floor'); // Omen (0.78×1.25, on desk-1's tabletop, anchor L593)
    addAoDecal(1.26, 1.20, 3.15, T_FLOOR + 0.002, 3.15, 'floor');         // NAS (1.05×1.0, anchor L684)
    addAoDecal(1.01, 1.01, 2.7525, T_FLOOR + 0.002, -3.4, 'floor');       // bedside table (0.845², anchor L1160)
    addAoDecal(1.32, 1.92, -1.04, T_FLOOR + 0.002, -0.2, 'floor');       // dog blanket (v55.8 T10: 1.1×1.6, anchor grep "object #17 carpet"; the center is covered by the blanket itself, only the outer 10% halo ring reads)
    // Wall-base vertical gradient strips ×3 (width 0.25): the radial texture flattened into a vertical strip → the dark core sits 0.02 (≈1px) just above the floor top, fading upward to 0 at 0.27;
    // the radial falloff of both full-wall textures hits exactly 0 at their ends (inner corner / free end) → add one 2.5m reinforcement strip at the inner corner so the wall corner is darkest (real AO corner accumulation)
    addAoDecal(8.0, 0.25, 0, T_FLOOR + 0.02, -3.99, 'wallz');            // back wall (full length 8m, 1cm in front of the z=−4 inner face)
    addAoDecal(8.0, 0.25, -3.99, T_FLOOR + 0.02, 0, 'wallx');            // left wall (full length 8m, 1cm in front of the x=−4 inner face)
    addAoDecal(2.5, 0.25, -2.75, T_FLOOR + 0.02, -3.99, 'wallz');        // inner-corner reinforcement (back-wall segment x −4..−1.5)

    // v54.0 day/night alternating cycle: the desk-lamp point lights living inside the block scope (the lampA/lampB construction block) have their references lifted — recursive lookup by name (house subtree)
    const lightA = house.getObjectByName('lampA-light') as THREE.PointLight;
    const lightB = house.getObjectByName('lampB-light') as THREE.PointLight;

    // v54.0 night water surface (day/night cycle): deep base + faint wave texture + starfield fade band + moon, layered above the daytime water (y 4mm higher, renderOrder 1),
    // opacity=N driven by tick; the fade-band geometry reuses the v53.9d pixel mapping ((409,410)→(306,307), color = night sky #0a1428)
    const waterNightCv = document.createElement('canvas');
    waterNightCv.width = 1024; waterNightCv.height = 1024;
    {
      const nw = waterNightCv.getContext('2d')!;
      nw.fillStyle = '#0d2440'; nw.fillRect(0, 0, 1024, 1024); // deep-night sea floor
      const nwrnd = (s: number) => { const x = Math.sin(s * 12.9898) * 43758.5453; return x - Math.floor(x); };
      // 45 long swell columns (same geometry as the day version, alpha lowered)
      for (let i = 0; i < 45; i++) {
        const bx = nwrnd(i * 1.7 + 3) * 1024, by = nwrnd(i * 2.3 + 11) * 1024;
        const L = 150 + nwrnd(i * 3.1 + 7) * 250;
        nw.strokeStyle = 'rgba(140,170,215,' + (0.05 + nwrnd(i * 4.7 + 23) * 0.04) + ')';
        nw.lineWidth = 2 + nwrnd(i * 5.3 + 31) * 2;
        for (const dx of [-1024, 0, 1024]) {
          nw.beginPath(); nw.moveTo(bx + dx, by + dx); nw.lineTo(bx + dx + L, by + dx + L); nw.stroke();
        }
      }
      // 120 small wave crests (alpha lowered)
      for (let i = 0; i < 120; i++) {
        const bx = nwrnd(i * 1.7 + 40) * 1024, by = nwrnd(i * 2.3 + 48) * 1024;
        const r = 12 + nwrnd(i * 3.1 + 55) * 38;
        const a = 0.02 + nwrnd(i * 4.7 + 61) * 0.03;
        nw.strokeStyle = 'rgba(255,255,255,' + a + ')';
        nw.lineWidth = 2 + nwrnd(i * 5.3 + 67) * 1.5;
        for (const dx of [0, 1024]) {
          nw.beginPath(); nw.arc(bx + dx, by, r, Math.PI * 0.15, Math.PI * 0.85); nw.stroke();
        }
      }
      // Stars moved out of the ground texture (v55.8 T12): star dots painted on the ground texture are squashed into 1:√3 horizontal ellipses by the isometric projection, then blurred into soft-edged white blobs by the
      //   ~4px-per-texel linear magnification (4 visible blobs at the ang0 night phase = the 4 visible stars in this band) → switched to independent Points sharp crosses (see starPts after moonBill)
      // Moon moved out of the ground texture (v54.6f): under orthographic isometric a ground circle is always a 1:√3 horizontal ellipse; texture pre-distortion is fragile and its top falls out of frame → switched to an independent vertical billboard drawing a true circle (see moonBill after waterNight)
      // Horizon fade (same geometry as v53.9d, night sky color)
      const nf = nw.createLinearGradient(409, 410, 306, 307);
      nf.addColorStop(0, 'rgba(10,20,40,0)');
      nf.addColorStop(0.816, 'rgba(10,20,40,0.9)');
      nf.addColorStop(1, 'rgba(10,20,40,1)');
      nw.fillStyle = nf; nw.fillRect(0, 0, 1024, 1024);
    }
    const waterNightTex = new THREE.CanvasTexture(waterNightCv);
    waterNightTex.colorSpace = THREE.SRGBColorSpace;
    waterNightTex.wrapS = THREE.RepeatWrapping;
    const waterNightMat = new THREE.MeshBasicMaterial({ map: waterNightTex, transparent: true, opacity: 0, depthWrite: false });
    const waterNight = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), waterNightMat);
    waterNight.rotation.x = -Math.PI / 2;
    waterNight.position.y = WATER_Y + 0.004; // 4mm above the daytime water surface
    waterNight.renderOrder = 1;
    waterNight.visible = false;
    scene.add(waterNight);

    // ---- v54.6f: moon switched to an independent vertical billboard (rounder + half the size) ----
    // Drawing the moon on the ground texture: under orthographic isometric the ground circle is always a 1:√3 horizontal ellipse; texture pre-distortion (rotate+scale) is fragile, easily top-out of frame and hard to control precisely
    // → an independent small plane facing the camera head-on (billboard), the texture draws a true circle, so it stays round at any size; explicit world-unit size, adjustable position.
    // Size: disk radius 0.62 world units → screen diameter 0.62*72*2≈90px (half of the old ellipse's 186px width); halo gathered onto the plane's 2.4 (outer diameter ~173px).
    // Position: keeps the old moon's world x/z (-0.70,·,-14.77); y=1.0 puts the whole halo (plane half-width 1.2) with its bottom edge just above the water line — the halo fades smoothly on all sides without a straight edge cut by the waterline.
    const moonCv = document.createElement('canvas');
    moonCv.width = 256; moonCv.height = 256;
    {
      const mc = moonCv.getContext('2d')!;
      const mg = mc.createRadialGradient(128, 128, 0, 128, 128, 128);
      // Solid bright disk inside 0.517 (=0.62/1.2, plane half-width 1.2 world units), outer edge soft halo fading to the edge
      mg.addColorStop(0.0, 'rgba(233,241,255,0.95)');
      mg.addColorStop(0.517, 'rgba(233,241,255,0.95)');
      mg.addColorStop(0.58, 'rgba(225,236,255,0.5)');
      mg.addColorStop(1.0, 'rgba(220,232,255,0)');
      mc.fillStyle = mg; mc.fillRect(0, 0, 256, 256);
    }
    const moonTex = new THREE.CanvasTexture(moonCv);
    moonTex.colorSpace = THREE.SRGBColorSpace;
    const moonMat = new THREE.MeshBasicMaterial({ map: moonTex, transparent: true, opacity: 0, depthWrite: false });
    const moonBill = new THREE.Mesh(new THREE.PlaneGeometry(2.4, 2.4), moonMat);
    moonBill.position.set(-0.70, 1.0, -14.77); // old moon world x/z + floating in the air (halo bottom edge kept above the water surface)
    moonBill.renderOrder = 2; // above the night water surface
    moonBill.visible = false;
    scene.add(moonBill);

    /* ---- v55.8 T12 moon reflection (vertically stretched light column on the water) ----
     * Chose: a 0.3×3 additive plane on the water (AdditiveBlending, color 0xcfe0ff, opacity 0.35·dnN), long axis along world (1,0,1)
     *   (under the isometric camera that direction = screen straight vertical; the screen-width direction (1,0,−1) is unchanged → screen x in the same column as the moon ≈1500).
     *   Position derived by mirror reflection: the moon center sits h=1.2 above the water; the reflection center lies below the moon, at the moon-to-water point then along (1,0,1) by d, so the screen downward offset = the moon-to-water-point screen distance
     *   (d/√3 = h·2/√6 → d=√2·h≈1.70 → x/z each +1.2); center (0.5, ·, −13.57), screen y≈259, column length 3 → ~125px on screen (y≈196–321, top tucked under the moon halo's lower edge).
     *   Texture split into two: map = broken ripples (discrete horizontal bright dashes, RepeatWrapping; offset.y scrolls inside tick = glint flow);
     *   alphaMap = static envelope (horizontal Gaussian center + vertical fade at both ends) — since r151+ each texture has independent uv transforms, scrolling map doesn't carry the envelope along, column boundaries stay constant.
     * Why additive: a reflection = reflected light overlaid on the water; it doesn't cover the base color, the night water texture shows through; no ordering relationship needed.
     * Rejected: real reflection (Reflector / mirrored render target — an extra render pass per frame, TV can't afford it, and the background moon is a billboard, not a real light source);
     *   a single texture with the envelope scrolling (the envelope would scroll along, hard seams appear at both ends).
     * Assumptions: camera isometric (1,1,1), moonBill position (−0.70,1.0,−14.77) unchanged, WATER_Y=−0.2; y taken as WATER_Y+0.012, above seaGrad(+0.01) / waterFade(+0.002, which writes depth).
     * Invalidated if: the moon moves / the camera azimuth changes → this plane's position must be recomputed per the formula above; when solo re-aims, the reflection follows world coordinates (same reference frame as the moon, stays aligned). */
    const glintCv = document.createElement('canvas');
    glintCv.width = 64; glintCv.height = 256;
    {
      const gc = glintCv.getContext('2d')!;
      const grnd = (s: number) => { const x = Math.sin(s * 12.9898) * 43758.5453; return x - Math.floor(x); };
      // 80 discrete horizontal bright dashes (width 6–30px, height 2–4px), vertical periodicity (drawn doubly at y and y±256) keeps RepeatWrapping seamless
      for (let i = 0; i < 80; i++) {
        const w = 6 + grnd(i * 2.3 + 5) * 24, h = 2 + grnd(i * 3.7 + 9) * 2;
        const x = grnd(i * 1.9 + 13) * (64 - w), y = grnd(i * 4.1 + 17) * 256;
        gc.fillStyle = 'rgba(255,255,255,' + (0.45 + grnd(i * 5.9 + 21) * 0.55) + ')';
        gc.fillRect(x, y, w, h); gc.fillRect(x, y - 256, w, h); gc.fillRect(x, y + 256, w, h);
      }
    }
    const glintTex = new THREE.CanvasTexture(glintCv);
    glintTex.wrapS = THREE.RepeatWrapping; glintTex.wrapT = THREE.RepeatWrapping;
    const glintEnvCv = document.createElement('canvas');
    glintEnvCv.width = 64; glintEnvCv.height = 256;
    {
      const ec = glintEnvCv.getContext('2d')!;
      const hg = ec.createLinearGradient(0, 0, 64, 0); // horizontal: solid center, soft edges on both sides
      hg.addColorStop(0, 'rgba(0,0,0,1)'); hg.addColorStop(0.2, 'rgba(255,255,255,1)');
      hg.addColorStop(0.8, 'rgba(255,255,255,1)'); hg.addColorStop(1, 'rgba(0,0,0,1)');
      ec.fillStyle = hg; ec.fillRect(0, 0, 64, 256);
      const vg = ec.createLinearGradient(0, 0, 0, 256); // vertical: the top end (near the moon) fades in to meet the moon halo, the bottom end (near the viewer) fades out
      vg.addColorStop(0, 'rgba(0,0,0,1)'); vg.addColorStop(0.15, 'rgba(0,0,0,0)');
      vg.addColorStop(0.55, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,1)');
      ec.fillStyle = vg; ec.fillRect(0, 0, 64, 256);
    }
    const glintEnvTex = new THREE.CanvasTexture(glintEnvCv);
    const moonGlintMat = new THREE.MeshBasicMaterial({
      color: 0xcfe0ff, map: glintTex, alphaMap: glintEnvTex, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const moonGlint = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 3), moonGlintMat);
    moonGlint.rotation.order = 'YXZ';
    moonGlint.rotation.set(-Math.PI / 2, Math.PI / 4, 0); // Rx flattens → Ry 45°: local +Y (texture top) points to (−1,0,−1) = away from the camera = screen up (the near-moon end)
    moonGlint.position.set(0.5, WATER_Y + 0.012, -13.57);
    moonGlint.renderOrder = 3;
    moonGlint.visible = false;
    scene.add(moonGlint);

    /* ---- v55.8 T12 night white blobs triaged → stars: sharp crosses (static) ----
     * Triage: the 4 soft-edged white blobs in the ang0 night phase = the 4 stars whose brightness is actually visible inside the night water texture's "sky fade band" (px+py∈[655,815])
     *   (screen (1487,264)/(1087,235)/(1015,185)/(586,219, occluded by the left wall)), squashed into horizontal ellipses by the isometric projection + texel-magnified blurred edges → read as blobs.
     * Chose: the original star table (same nwrnd sequence, same texture-coord→world-coord mapping) converted once into THREE.Points, 5×5 cross sprites (arm length 2px, Nearest, no interpolation)
     *   sizeAttenuation=false constant 5px; brightness = original alpha × (1 − fade-band mask alpha), i.e. each star's lightness from the original composition is kept, only the form changes.
     *   Static: no twinkle — twinkling would need per-frame per-star brightness writes (per-frame color-buffer writes / canvas redraw, violating the TV zero-allocation red line).
     * Rejected: drawing crosses inside the texture (the ground texture is squashed and blurred the same way — never sharp); per-star Sprites (extra draw calls).
     * Assumptions: waterNight plane 60×60 with no offset/repeat drift (tick scrolls only waterTex, not waterNightTex); fade-band geometry (409,410)→(306,307) unchanged.
     * Invalidated if: the night water texture gains drift / the fade band changes → stars and band misalign, must sync.
     */
    const starPos: number[] = [], starCol: number[] = [];
    {
      const srnd = (s: number) => { const x = Math.sin(s * 12.9898) * 43758.5453; return x - Math.floor(x); };
      for (let i = 0; i < 150; i++) {
        const bx = srnd(i * 5.3 + 71) * 1024, by = srnd(i * 6.1 + 83) * 1024, s = bx + by;
        if (s < 655 || s > 815) continue;
        // Fade-band mask alpha (replicates the nf linear gradient: t=(819−s)/206; the 0→0.816 segment maps 0→0.9, the 0.816→1 segment maps 0.9→1)
        const t = Math.min(1, Math.max(0, (819 - s) / 206));
        const haze = t < 0.816 ? 0.9 * t / 0.816 : 0.9 + 0.1 * (t - 0.816) / 0.184;
        const k = (0.25 + srnd(i * 7.7 + 97) * 0.55) * (1 - haze);
        if (k < 0.1) continue; // stars invisible in the original image are not built as points
        starPos.push((bx / 1024 - 0.5) * 60, WATER_Y + 0.012, (by / 1024 - 0.5) * 60); // uv→world (rotation.x=−π/2, flipY)
        starCol.push(k * 0.92, k * 0.95, k); // pre-multiplied brightness (additive), color ≈ rgb(235,242,255)
      }
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.Float32BufferAttribute(starPos, 3));
    starGeo.setAttribute('color', new THREE.Float32BufferAttribute(starCol, 3));
    const starCv = document.createElement('canvas');
    starCv.width = 5; starCv.height = 5;
    {
      const sc = starCv.getContext('2d')!;
      sc.fillStyle = 'rgba(255,255,255,0.45)'; sc.fillRect(2, 0, 1, 5); sc.fillRect(0, 2, 5, 1); // outer arm ends
      sc.clearRect(2, 1, 1, 3); sc.clearRect(1, 2, 3, 1);
      sc.fillStyle = 'rgba(255,255,255,0.85)'; sc.fillRect(2, 1, 1, 3); sc.fillRect(1, 2, 3, 1); // inner arm segments
      sc.fillStyle = '#fff'; sc.fillRect(2, 2, 1, 1); // star core
    }
    const starTex = new THREE.CanvasTexture(starCv);
    starTex.magFilter = THREE.NearestFilter; starTex.minFilter = THREE.NearestFilter;
    starTex.generateMipmaps = false; // NPOT + Clamp + no mipmaps → WebGL1 (Ch56) does no POT resampling
    const starMat = new THREE.PointsMaterial({
      size: 5, sizeAttenuation: false, map: starTex, vertexColors: true, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    const starPts = new THREE.Points(starGeo, starMat);
    starPts.renderOrder = 3;
    starPts.visible = false;
    scene.add(starPts);

    // Foam band (v53.9d): the double-layer box read "hard-edged thin highlight, not soft" by eye → switched to a soft fog texture: 5 concentric ellipses with decreasing alpha simulate soft edges (no filter/blur, Ch56 compliant),
    //   one flat tiled quad per side pinned to the waterline (house child node, moves with the house's rise/fall). Texture 256×128, ellipses along the long axis.
    //   d3 (the project owner "both of them"): quad width 2.0→1.2 (half narrower), material op 0.85→0.5 (lighter); the hull water halo matWake is an independent material, unaffected.
    const foamCv = document.createElement('canvas');
    foamCv.width = 256; foamCv.height = 128;
    {
      const fg = foamCv.getContext('2d')!;
      // T14: alpha normalized. The old values 14..44 were all >1, canvas rgba() clamps straight to 1 → all 5 layers fully opaque,
      //   the foam outer edge = full white hard edge (scallop two-layer hard edge; T13 only worked around the wake, the foam around the house was untreated).
      //   /55 → 0.25..0.80: keeps the monotonic "outer faint → inner bright" shape, ratios unchanged; the outer layer 0.25 lets the foam edge
      //   fade from the water color at 30~40% instead of hard-cutting; the innermost + 5-layer composite ≈0.98, near full opacity (center brightness unchanged).
      const layers: [number, number, number][] = [[0.32, 40, 0.25], [0.5, 52, 0.34], [0.72, 68, 0.47], [0.9, 88, 0.62], [1.0, 112, 0.80]];
      // [scale, ry, alpha]: tightening and brightening layer by layer from outside in → bright center, soft edges
      for (const [sc, ry, al] of layers.reverse()) {
        fg.fillStyle = 'rgba(242,248,255,' + Math.min(1, al).toFixed(2) + ')';
        fg.beginPath(); fg.ellipse(128, 64, 112 * sc, ry, 0, 0, Math.PI * 2); fg.fill();
      }
      // v54.6h foam granules (daytime foam reads "flat, no texture", the animation is unreadable): random small white dots layered inside the long-axis ellipse band
      //   → the foam gains granular texture; when the house rises/falls the texture moves with it = wave feel (shared day/night; granules read clearer under the night's high contrast)
      let fseed = 7;
      const frnd = () => { fseed = (fseed * 9301 + 49297) % 233280; return fseed / 233280; };
      for (let i = 0; i < 150; i++) {
        const ang = frnd() * Math.PI * 2, rr = Math.sqrt(frnd());
        const px = 128 + Math.cos(ang) * 108 * rr, py = 64 + Math.sin(ang) * 46 * rr;
        const rad = 1.2 + frnd() * 3.2, a = 0.12 + frnd() * 0.30;
        fg.fillStyle = 'rgba(255,255,255,' + a.toFixed(2) + ')';
        fg.beginPath(); fg.arc(px, py, rad, 0, Math.PI * 2); fg.fill();
      }
    }
    const foamTex = new THREE.CanvasTexture(foamCv);
    const matFoam = new THREE.MeshBasicMaterial({ map: foamTex, transparent: true, opacity: 0.25, depthWrite: false }); // v54.6 (make the house foam more transparent) 0.4→0.25; d3 0.85→0.5; d4 0.5→0.4 (restore chain: 0.85/0.5/0.4/0.25)
    const foamQuads: [number, number, number, number][] = [ // [len, fx, fz, rotY]
      [10.4, 0, 4.7, 0], [10.4, 0, -4.7, 0], [10.4, 4.7, 0, Math.PI / 2], [10.4, -4.7, 0, Math.PI / 2],
    ];
    for (const [len, fx, fz, rotY] of foamQuads) {
      const f = new THREE.Mesh(new THREE.PlaneGeometry(len, 1.0), matFoam); // 2.0→1.2→1.0: narrowed step by step across d3/d4 (restore chain = 2.0/1.2)
      f.rotation.x = -Math.PI / 2;
      f.rotation.z = rotY; // flatten-after-rotate order is irrelevant (the quad lies flat)
      f.position.set(fx, WATER_Y + 0.02, fz);
      f.renderOrder = 5;
      house.add(f);
    }

    // v54.6h house under-shadow (the daytime foam area "has no animation at all" — pixel forensics confirmed it moves by day but with zero contrast:
    //   bright water ≈ white foam, brightness difference ≈0, invisible to the eye; at night the same motion but white waves on deep teal water = high contrast → "obvious")
    //   → the floating house casts a soft deep-blue shadow on the water, giving the white foam contrast (it pops out by day; the night scene is already dark, nearly invisible).
    const shadowCv = document.createElement('canvas');
    shadowCv.width = 256; shadowCv.height = 256;
    {
      const sc = shadowCv.getContext('2d')!;
      const sg = sc.createRadialGradient(128, 128, 0, 128, 128, 128);
      sg.addColorStop(0, 'rgba(14,32,62,0.40)');   // house center darkest (restore chain tuned to 0.40)
      sg.addColorStop(0.55, 'rgba(14,32,62,0.28)');
      sg.addColorStop(1, 'rgba(14,32,62,0)');
      sc.fillStyle = sg; sc.fillRect(0, 0, 256, 256);
    }
    const shadowTex = new THREE.CanvasTexture(shadowCv);
    const houseShadow = new THREE.Mesh(new THREE.PlaneGeometry(14, 14),
      new THREE.MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }));
    houseShadow.rotation.x = -Math.PI / 2;
    houseShadow.position.y = WATER_Y + 0.008; // above the water surface, below the foam (+0.02)
    houseShadow.renderOrder = 4; // below foam (5): white waves over deep shadow = contrast
    scene.add(houseShadow);

    // Small wooden boat (cabin + mast + triangular sail), (7,0) = lower-right of frame, slightly outward (v53.9b: the original (5,1) read "too small, cramped at the corner" by eye → moved out + whole ×1.4)
    const boat = new THREE.Group();
    /* #7 laser racing boat (CCORE track): the GLB is generated by ccore 4B + exported in the browser (wooden hull + large triangular laser sail + red sunburst emblem).
     * At the GLB origin the hull bottom sits at Y=-BOAT_GLB_BOT (the keel's lowest point); raising root.position.y=BOAT_GLB_BOT aligns the hull bottom to the
     * Group origin (0), so WATER_Y+0.05 in the frame loop is the waterline. Known to-do: the sail's number-texture quads "204571"/"GER" are currently invisible
     * due to an r160 GLTFExporter serialization bug, to be fixed separately (see the ccore-glb-3d-coder skill). */
    const BOAT_GLB_BOT = 1.306;
    parseGlb(BLENDER_ASSETS['BoatLaser'], (root) => {
      root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
      root.position.y = BOAT_GLB_BOT;
      boat.add(root);
    });
    /* v55.8 T13 wake soft edges: the original matWake reused foamTex — foamTex's ellipse-layer alphas were written as 14..44 (>1 clamped to 1 by canvas),
     * i.e. opaque hard-edged ellipses, reading on the water as 1~2px hard-edged polygonal light patches.
     * Chose: an independent 256×128 CanvasTexture with alpha baked per pixel at init (ImageData, one-time, zero per-frame allocation):
     *   the head anchored at u=0.22 (directly under the hull), falloff distance 0.22 toward the bow (-x) and 0.78 toward the stern (+x) → a short-headed, long-tailed teardrop;
     *   lateral half-width widens linearly from 0.55 at the head to 1.0 at the tail end → the wake opens slightly toward the back; alpha=(1-d)^1.4 falls smoothly to 0, no hard edge.
     *   Stern direction: the mast sits at x=-0.25, the sail foot (boom) extends to +x=0.3, the boom points aft → bow is -x, stern is +x, the wake stretches along +x.
     *   Plane 3.2×1.3 (3.2× the hull length 1.0; laterally slightly narrower than the original 1.8), center x=+0.9 so the u=0.22 head lands at x≈0.
     *   Blending trade-off: Normal + opacity 0.4 (the first version at 0.22 was nearly invisible in the day phase, tuned up by eye); rejected Additive — Additive saturates into a white hotspot on the bright day water and glows / show-steals in the night phase;
     *   Normal lerps toward the foam white, a consistent look across day and night and softer.
     * Assumptions: the boat only rises/falls and never translates (the frame loop only changes boat.position.y/rotation); a wake fixed on the water suffices (see the mounting comment below).
     * Invalidated if: the boat starts sailing around the house with changing heading → the wake must follow the heading again (per-frame copy of boat x/z and rotation.y, still zero allocation). */
    const wakeCv = document.createElement('canvas');
    wakeCv.width = 256; wakeCv.height = 128;
    {
      const wg = wakeCv.getContext('2d')!;
      const img = wg.createImageData(256, 128);
      const HEAD = 0.22, FWD = 0.22, AFT = 0.78;
      for (let y = 0; y < 128; y++) {
        for (let x = 0; x < 256; x++) {
          const u = (x + 0.5) / 256, v = (y + 0.5) / 128;
          const dx = u - HEAD;
          const nx = dx < 0 ? dx / FWD : dx / AFT;
          const spread = 0.55 + 0.45 * (dx > 0 ? Math.min(1, dx / AFT) : 0);
          const ny = (v - 0.5) / (0.5 * spread);
          const d = Math.sqrt(nx * nx + ny * ny);
          const a = d >= 1 ? 0 : Math.pow(1 - d, 1.4);
          const k = (y * 256 + x) * 4;
          img.data[k] = 242; img.data[k + 1] = 248; img.data[k + 2] = 255;
          img.data[k + 3] = Math.round(a * 255);
        }
      }
      wg.putImageData(img, 0, 0);
    }
    const wakeTex = new THREE.CanvasTexture(wakeCv);
    const matWake = new THREE.MeshBasicMaterial({ map: wakeTex, transparent: true, opacity: 0.4, depthWrite: false });
    const wake = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 1.3), matWake);
    wake.rotation.x = -Math.PI / 2;
    wake.renderOrder = 5;
    /* Mounted on the scene rather than on boat: the boat sways per-frame rotation.z ±0.06 / x ±0.045, so a wake as its child node has its far end (world ~3.5m out)
     * dragged ~0.2m below the water surface and depth-clipped by the water into a straight hard edge (measured in the self-check night image). The wake belongs to the water, not to the boat →
     * laid flat on the water at WATER_Y+0.02 (same layer height as the foam; the water is a flat plane), position/size converted from boat (7,·,0)×1.4 into world:
     * center x=7+0.9×1.4, scale 1.4. Trade-off: the wake doesn't sway when the boat rises/falls — consistent with physics.
     * Invalidated if: boat position/scale changes, this must sync (see the two lines below boat.position.set). */
    wake.position.set(5.9, WATER_Y + 0.02, 0.6);
    wake.scale.set(0.6, 0.6, 0.6);
    wake.rotation.y = Math.PI / 2;   // wake behind the boat, toward the platform
    scene.add(wake);
    boat.position.set(6.4, WATER_Y + 0.05, 0.6);
    boat.scale.set(0.6, 0.6, 0.6);
    boat.rotation.y = Math.PI / 2;   // 90° (turn the boat 90 degrees)
    scene.add(boat);

    // Seagulls ×2 (body + two wing triangles; slow flight around the house at radius 4.5, constant height skimming across the roofline — v53.9b eye check "invisible" → ×1.5 enlarge;
    //   v54.4 radius 5.5→7.5 + phase modulation for constant height; v55.8 T05: whole ×0.6 (1.5→0.9), radius 7.5→4.5, H0 9.9→8.4, flap ±25°; RT-1: H0 back to 9.9, drop the bob, scale 0.85)
    const matGull = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }); // v54.3 (make them white) dark gray 0x2c3140→pure white; v53.9c keeps double-sided (culled front side would be "invisible")
    // v54.3 wing surface: the original triangle had all three points at x=0 (a fore-aft sliver = reads as "one line") → swept wing surfaces with fore/aft chord widths, extending left/right along local +z
    // v54.3b (eye check gull1: wings still thin as lines / body too small): chord 0.14→0.24, span 0.5→0.62, swept-tail up-thickness thickened
    const wingGeo = new THREE.BufferGeometry();
    wingGeo.setAttribute('position', new THREE.Float32BufferAttribute([
      0.14, 0, 0,         // leading-edge root (near the body)
      -0.16, 0, 0.10,     // trailing-edge root (chord 0.30 — v54.3c: eye check "wings still thin as needles", chord/span ratio 2.6→1.9)
      -0.02, 0.04, 0.56,  // wing tip (sweep + outward spread 0.56 + dihedral 0.04)
    ], 3));
    wingGeo.computeVertexNormals();
    // v54.3 bird-part kit (body = ellipsoid, head = sphere, beak = cone, tail = small triangle; the original flat box "felt cylindrical" → reshaped into a bird-like silhouette)
    // v54.3b: the whole bird enlarged one notch (body 0.09→0.10 and scale 1.5→1.6, beak 0.07→0.10, tail span 0.06→0.10 / length 0.10→0.14)
    const bodyGeo = new THREE.SphereGeometry(0.10, 10, 8);
    const headGeo = new THREE.SphereGeometry(0.055, 8, 6);
    const beakGeo = new THREE.ConeGeometry(0.03, 0.12, 6); // v54.3c: beak thickened and lengthened again (eye check "beak invisible")
    const tailGeo = new THREE.BufferGeometry();
    tailGeo.setAttribute('position', new THREE.Float32BufferAttribute([
      -0.13, 0, 0.05,
      -0.13, 0, -0.05,
      -0.27, 0.05, 0,
    ], 3));
    tailGeo.computeVertexNormals();
    const gulls = [0, 1].map(() => {
      const g = new THREE.Group();
      const body = new THREE.Mesh(bodyGeo, matGull);
      body.scale.set(1.6, 0.8, 0.85); // long axis = x = flight direction
      g.add(body);
      const head = new THREE.Mesh(headGeo, matGull);
      head.position.set(0.15, 0.055, 0);
      g.add(head);
      const beak = new THREE.Mesh(beakGeo, matGull);
      beak.rotation.z = -Math.PI / 2; // cone tip pointing forward +x
      beak.position.set(0.24, 0.05, 0);
      g.add(beak);
      const tail = new THREE.Mesh(tailGeo, matGull);
      g.add(tail);
      const wingL = new THREE.Mesh(wingGeo, matGull);
      const wingR = new THREE.Mesh(wingGeo, matGull);
      wingR.scale.z = -1;
      g.add(wingL); g.add(wingR);
      g.scale.set(0.85, 0.85, 0.85); // v55.8 RT-1: 0.9→0.85 (top-edge margin restored after raising); T05: 1.5→0.9 (whole ×0.6; on-screen area ×0.36 under orthographic projection → a single bird ≤40% of the baseline, acceptance)
      scene.add(g);
      return { g, wingL, wingR };
    });

    // ---- WebGL context-loss protection (TV flicker fix, v5) ----
    // The Mali-G51 under sustained heavy load (the VSM extra blur pass) can have the driver drop the context → the canvas goes black, the room disappears.
    // preventDefault declares self-management; on restore, force material recompile and shadow-map rebuild.
    const diag = { ctxLost: 0, renderErrs: 0, shadowOn: true, lastFrame: 0 };
    renderer.domElement.addEventListener('webglcontextlost', (e: Event) => {
      e.preventDefault();
      diag.ctxLost++;
    });
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      diag.shadowOn = true;
      renderer.shadowMap.enabled = true;
      scene.traverse((o) => {
        const m = o as THREE.Mesh;
        if (m.isMesh) {
          const mm = m.material as THREE.Material | THREE.Material[];
          const arr = Array.isArray(mm) ? mm : [mm];
          for (let j = 0; j < arr.length; j++) arr[j].needsUpdate = true;
        }
      });
    });

    // ---- v52.0: live-house data layer (/api/all polled every 15s → named state channels + whiteboard TODO; mapping table see REQUIREMENTS §4.3) ----
    const sb = bindTwinStates(scene, (items) => drawWb(items), setDemo);
    // ---- Render loop (frame-rate capped + fault-tolerant; v51.26 fixed 0° view: ambient rotation cancelled, house always 0°; live-house micro-motion comes later) ----
    const startTs = performance.now(); // watchdog exemption window (v51.26: no longer used for rotation timing)
    let raf = 0;
    let last = 0;
    const frameMs = 1000 / (lowGpu ? 24 : FPS_CAP); // TV/phone 24fps: weak-GPU load dropped another notch (v52.3 phone profile)
    // v51.26 (the original decision): cancelled the ±40° ambient back-and-forth rotation (introduced in v11, amplitude fixed at 40° in v28) → fixed 0° isometric view.
    // ?static=<angle> kept: an aid for solo close-ups / acceptance screenshots (freeze at a specified angle; bookcase front = 45); ?static=1 defaults to -16°; no parameter = 0°.
    const staticMode = new URLSearchParams(window.location.search).has('static');
    if (staticMode) {
      const sv = new URLSearchParams(window.location.search).get('static');
      const deg = sv !== null && sv !== '' && sv !== '1' ? parseFloat(sv) : -16;
      house.rotation.y = (deg * Math.PI) / 180;
      /* v55.9 T21 (#20 + #19 straight segments): when static≠0, re-fit the key / winDay shadow frustum by the rotation angle (one-time setup, zero per-frame allocation).
       * Mechanism: in three.js, fragments outside the frustum are judged "no shadow = fully lit" → the frustum side edges draw a 1px hard line on shadow-receiving surfaces. Both edges are light-space x constant lines:
       *   the key light-space x axis ≈ (0.9965,0,−0.083) contains no y → its boundary on the back wall is a vertical line; at static=45 left=−4.04 lands at screen x≈601 (analytic value 601.0)
       *     = #20: the left wall's shadow on the back wall is cut at x=601, leaving a "fake bright band" from 601 leftward to the wall corner; the ±0.04 bob / 0.3° roll push this line 1px left/right,
       *     so it shows up as "still=8 no bug / 15·22 has bug" when measured only across col601→602 — in fact it is the same edge shifting across pixels, not a new phase-dependent mechanism;
       *   winDay (mounted on house, rotates with it): light-space x depends only on Pz−Px, while isometric screen x ∝ Px−Pz → the boundary is always a vertical line on screen;
       *     at static=45 right=+7 ⇔ Pz−Px=8.87 → screen x≈333 = the #19 straight segment: the kraken (light-space x 4.26..9.92) right half falls outside the frustum, its shadow on the water is cut by a straight line;
       *     in the night state winDay intensity →0 and kr=0 gives no projection body → neither case can be measured, consistent with the measurements.
       * Chose: the same recipe as RT-2 (transform the envelope points into light space and take extremes, x/y ×1.1, near ×0.9, far ×1.1), recomputed at the actual angle, unioned with the 0° values (expand only, never shrink);
       *   key envelope = house shell (RT-2's original definition: local x/z ±4.2, y 0..wall top); winDay envelope = house shell ∪ kraken motion box (KX±2, KZ±2, water surface..emergence+1.6m).
       *   static=45 computed: key ±5.27 / top 8.57 / bottom −3.37 / near 7.23 / far 21.27; winDay right 7→10.91 (the rest unchanged).
       * Rejected: uniform widening across all angles (T19's ±10/±20) — the 0° production view would lose half its texel density for free and the VSM soft edges would widen; and 0° doesn't produce these two edges anyway.
       * Assumptions: light position / house scale / kraken anchors unchanged; effective only when static≠0, the no-parameter 0° path is bit-identical with RT-2.
       * Known residue (outside this task): at 0° the kraken's light-space x also reaches 7.93>7 (winDay) and −7.66<−4.04 (key), so its water shadow is cut the same way — just with the edges as diagonal lines on screen. */
      if (Number.isFinite(deg) && deg % 360 !== 0) {
        house.updateMatrixWorld(true);
        const tv = new THREE.Vector3();
        const wallTop = T_FLOOR + H_WALL;
        const fitShadow = (light: THREE.DirectionalLight, boxes: number[][], local: boolean[]) => {
          light.updateMatrixWorld(true);
          light.target.updateMatrixWorld(true);
          light.shadow.updateMatrices(light);
          const inv = light.shadow.camera.matrixWorldInverse;
          let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, d0 = Infinity, d1 = -Infinity;
          boxes.forEach((b, bi) => {
            for (let i = 0; i < 8; i++) {
              tv.set(i & 1 ? b[3] : b[0], i & 2 ? b[4] : b[1], i & 4 ? b[5] : b[2]);
              if (local[bi]) house.localToWorld(tv);
              tv.applyMatrix4(inv);
              x0 = Math.min(x0, tv.x); x1 = Math.max(x1, tv.x);
              y0 = Math.min(y0, tv.y); y1 = Math.max(y1, tv.y);
              d0 = Math.min(d0, -tv.z); d1 = Math.max(d1, -tv.z);
            }
          });
          const c = light.shadow.camera;
          c.left = Math.min(c.left, x0 * 1.1); c.right = Math.max(c.right, x1 * 1.1);
          c.bottom = Math.min(c.bottom, y0 * 1.1); c.top = Math.max(c.top, y1 * 1.1);
          c.near = Math.min(c.near, d0 * 0.9); c.far = Math.max(c.far, d1 * 1.1);
          c.updateProjectionMatrix();
        };
        const shell = [-4.2, 0, -4.2, 4.2, wallTop, 4.2]; // house-local
        const krakenBox = [KX - 2, WATER_Y, KZ - 2, KX + 2, K_UP_Y + 1.6, KZ + 2]; // world
        fitShadow(key, [shell], [true]);
        fitShadow(winDay, [shell, krakenBox], [true, false]);
      }
    }
    applySoloAim(); // v41.5: aim after the house rotation/scale freeze (since v51.26 the house defaults to a constant 0°; at static the specified angle is used)
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < frameMs) return;
      last = now;
      try {
        sb.frame(dbgStill ? stillV * 1000 : now); // v52.0: live-house micro-motion (slow pulse of device status lights / printing blink) (v55.8 R4 #22: pin the phase when still — device screen content varies with now, not freezing would break determinism)
        const tSec = dbgStill ? stillV : now / 1000; // v55.8 R4 #22: with ?still=t pin the phase at that second (slow ambient motion all frozen, controlled screenshots deterministic)
        cloudTex.offset.x = -((tSec % 120) / 120); // v53.8 outside-window cloud-sea slow drift: 120s per loop (same mechanism as the marquee; the negative sign = drift left, direction adjustable by eye check) (v55.8 R4: switched to tSec, freezable with still=1)
        lcGlowTex.offset.y = -((tSec % (12 / 1.3)) / (12 / 1.3)); // v53.4 marquee speed-up: the project owner 11-02 "+30%" → period 12s/1.3≈9.23s per full loop (linear flow ×1.3), still flowing up along the column (v52.1 measured: negative offset = upward) (v55.8 R4: switched to tSec)
        // v53.9 sea + floating house: house bob ±0.04/6s + roll/pitch combined waves of different periods (no looping feel; rotY untouched = static preserved)
        house.position.y = 0.04 * Math.sin(tSec * (Math.PI / 3));
        house.rotation.z = 0.005 * Math.sin(tSec * (Math.PI * 2 / 11));
        house.rotation.x = 0.004 * Math.sin(tSec * (Math.PI * 2 / 9) + 1.3);
        waterTex.offset.x = -((tSec % 150) / 150); // water slow drift 150s per loop (same mechanism as the marquee / cloud-sea) (v55.8 R4: switched to tSec)
        boat.position.y = WATER_Y + 0.05 + 0.035 * Math.sin(tSec * 0.9 + 2.1); // boat rises independently
        boat.rotation.z = 0.06 * Math.sin(tSec * 0.9 + 2.1);
        boat.rotation.x = 0.045 * Math.sin(tSec * 0.62);
        gulls.forEach((o, i) => {
          const th = tSec * 0.14 + i * Math.PI; // v54.4: radius 5.5→7.5 around the house (the two birds in antiphase)
          // v54.4 height modulated by phase (eye check: any fixed-height circular orbit projects onto the house's middle at the near-side phase):
          //   under isometric projection screen height view_y=(2y−x−z−6.2)/√6 (camera up=(−1,2,−1)/√6) → circular orbit vertical swing ±r/√3,
          //   take y = 10.0 + (r/√2)·cos(θ−45°) to cancel the swing → gulls fly level at constant height (view_y≈5.7, ~49px above the roof line 5.02), never pressing on the house
          // ---- v55.8 T05 (gulls shrunk + wing flapping: what was chosen / why / what was rejected / assumptions / invalidation) ----
          // Chose: radius 7.5→4.5 (the task brief says "5.5→4.5" — 5.5 is the stale v53.9b value, the current value since v54.4 is 7.5; the target value 4.5 is taken as written),
          //      swing 5.3→3.18 (=4.5/√2, keeping the constant-height cancellation formula), H0 9.9→8.4 (constant-height baseline lowered 1.5 world units ≈88px on screen).
          // Why: acceptance "white mask bbox top ≥70px throughout" (in the current build the 1.5× wing tips are clipped to y=0 by the top edge at the flap peak).
          //      Vertex-level simulation (orthographic camera frustumH 12.5, 72px/unit): at H0=8.4 the 60s full-phase sweep gives top_min≈82px.
          // Rejected: keeping H0 at 9.9 (with only the ×0.6 shrink, top≈0 still touches the top edge and fails the ≥70px requirement);
          //      tightening the ±0.4 bob (outside this task's scope, and the H0=8.4 margin already covers the bob peak).
          // Assumptions: viewport 1600×900 (locked by cap.sh); radius 4.5 < house half-diagonal 5.66 → far-phase gulls are occluded by the roof,
          //      near-phase gulls fly in front of the roof line (hugging the ridge, not the v54.4 "never press the house" posture — the acceptance only constrains top≥70px;
          //      the occlusion / ridge-hugging trade-off is reported in the delivery message for the project owner to adjudicate).
          // Invalidated if: frustumH moves off 12.5 or the viewport is no longer 900px tall → the 72px/unit and H0=8.4 calibrations fail.
          // ---- v55.8 RT-1 (R1 re-review revision: in T05 the far-phase gulls are clipped by the back wall) ----
          // Chose: H0 8.4→9.9 (back to the v54.4 value), swing 3.18 untouched (keeps the constant-height cancellation), drop the ±0.4 bob, scale 0.9→0.85.
          // Why: the wall skin sits at world ±3.40 (local 4.2×0.81); the far half of r=4.5 is behind the wall; the wall top is at world y≈6.15.
          //      At H0=8.4 the far-side y=5.22 (the bob dips it to 4.82) → clipped by the wall. Now the far-side center y=9.9−3.18=6.72,
          //      vertex-level simulation (wing tips down-flap 25°): the gull's lowest vertex behind the wall is y=6.55, 0.4 above the wall top → never clipped at any phase.
          //      Dropping the bob: the bob would press the lowest point down another 0.4 and raise the screen top another ~24px, eating margin at both ends; the period parameters (0.14 / 6.5) are untouched.
          // Rejected: also satisfying T05's "top≥70px". The root conflict: a constant-height orbit sends both birds through the screen center (θ=45°/225°),
          //      which is exactly the back-wall corner apex (screen y≈72px). Not pressing the house means flying above the apex, so top must be <72px.
          //      The simulation's full-phase top_min≈19px (only the not-clipped-by-top-edge requirement remains), adjudicated by the coding agent / the project owner.
          //      Nor was the radius reduced to <4.5, nor the orbit center moved inside the house (that would draw the birds on the wall face = pressing the house).
          // Invalidated if: wall height / house scale / frustumH / camera center change → the 6.15 wall-top and 72px apex calibrations fail, must recompute.
          // Flapping: ±25° (0.4363rad; the original 0.42rad≈24° brought to the spec value). The task brief writes rotation.z, but the wing surfaces extend along local ±z
          //   (since v54.3); rotation.z twists the wing around the span (the chord swings only ~5px, no visible flapping); the flapping axis for z-direction wings = the body-length axis x,
          //   so v54.3c's existing rotation.x flapping is kept, amplitude at the spec's 25° — the deviation is reported in the delivery message.
          const u = Math.cos(th - Math.PI / 4); // +1 = near-side phase (toward the camera (1,1,1)), −1 = far side
          o.g.position.set(4.5 * Math.cos(th), 9.9 + 3.18 * u, 4.5 * Math.sin(th)); // v55.8 RT-1: H0 8.4→9.9, dropped the ±0.4 bob (far-side lowest y=6.72, see the comment block above)
          o.g.rotation.y = -th - Math.PI / 2; // head faces the direction of travel
          const flap = 0.4363 * Math.sin(tSec * 6.5 + i * 1.9); // wing flap ±25° (v55.8 T05 spec value; v54.3c: 0.6→0.42 narrowed — eye check "the two wings look unbalanced" on static frames)
          o.wingL.rotation.x = flap;
          o.wingR.rotation.x = -flap;
        });
        updateKraken(now); // v55.7 Cthulhu kraken: 45s cycle — emerge / thrash tentacles out of the water / sink back + ?kr=N freezes the phase
        // v53.10 neon sign slow color cycle: 30s per full hue loop (the project owner "slow color-changing cycle"); the texture is neutral gray-white, the hue comes entirely from tint multiplication — zero canvas redraws
        const neonH = Number.isFinite(dbgHue) ? (((dbgHue % 1) + 1) % 1) : (NEON_START_HUE + tSec / 30) % 1; // v54.6k: ?hue=N freezes the hue (controlled experiment)
        neonTint.setHSL(neonH, 0.85, 0.58);
        neonMat.color.copy(neonTint);
        neonMat.emissive.copy(neonTint);
        neonLight.color.copy(neonTint); // the wall color pool follows the sign's color
        neon.position.y = 5.42 + 0.07 * Math.sin(tSec * 0.9); // v54.5 floating feel: beyond the 0.19 off-wall distance, add ±0.07 (≈4px) slow float (period ~7s), only scalar writes per frame
        // v54.0 day/night alternating cycle (day = window light as the primary illumination + lamps off / night = window black with no light in + all lamps on but the overall tone darkened, two poles alternating)
        // 80s cycle: day 30 → dusk 6 (smoothstep) → night 30 → dawn 6; N = the night factor 0..1
        const dnCyc = Number.isFinite(dbgDn) ? dbgDn : tSec % 80; // v55.7c: ?dn=N freezes the phase (controlled screenshots)
        let dnN = 0;
        if (dnCyc >= 30 && dnCyc < 36) { const u = (dnCyc - 30) / 6; dnN = u * u * (3 - 2 * u); }
        else if (dnCyc >= 36 && dnCyc < 66) dnN = 1;
        else if (dnCyc >= 66 && dnCyc < 72) { const u = (dnCyc - 66) / 6; dnN = 1 - u * u * (3 - 2 * u); }
        kDnN = dnN; // v55.8 T11: lets updateKraken's night halo / waterline disc read the day/night factor (lags one frame, see the kraken section comment)
        // Lights (day value → night value lerp)
        matGull.color.setRGB(1 - 0.9 * dnN, 1 - 0.8 * dnN, 1 - 0.7 * dnN); // v54.7 (the birds should also be darker in night mode, so they don't look like bright white paper cards) day pure white → deep-night gray (0.1, 0.2, 0.3)
        matFoam.opacity = 0.25 + 0.30 * (1 - dnN); // v54.6h (daytime foam has zero contrast, the animation can't be read) day 0.55 richer and pops out / night 0.25 kept (restore-chain fixed value 0.25)
        matWake.opacity = 0.4 * (1 - 0.7 * dnN); // v55.8 T15 (OPEN-ITEM #15): wake day 0.4 → night 0.12 — at night the wake's excess over the sea surface drops −59% (31.9→23.1, sea floor base 17.0; the original absolute criterion "darker than the moon-shadow column" is physically unreachable — the wake covers the sea surface), the incandescent feel is gone and it no longer reads as a bow headlight
        hemi.intensity = 1.35 - 0.85 * dnN; // v55.8 merged adjudication: day end 1.35 (T01 widens the direct-light ratio) → night end 0.5 (T04 cold-blue dominant; RT-3 backfills 0.35→0.5 for the night phase being too dark)
        hemi.color.copy(hemiColD).lerp(hemiColN, dnN);
        hemi.groundColor.copy(hemiGndD).lerp(hemiGndN, dnN); // v55.8 T01 ground color day warm → night original value (zero allocation)
        key.intensity = 1.75 - 1.7 * dnN; // v55.8 T01 day 1.15→1.75 → night 0.05 unchanged
        back.intensity = 1.0 - 0.96 * dnN; // v54.1 0.8→1.0 →0.04
        moonFill.intensity = 0.45 * dnN; // v55.8 RT-3 cold moon fill light: day 0 → night 0.45
        winFill.intensity = 12.0 - 12.0 * dnN; // v55.4 (the top light's hotspot on the bed was especially white in daytime) day 24→12 −50% → night 0 unchanged (the hotspot enlargement went through the cone angle 0.5→0.686, see the SpotLight construction above)
        winDay.intensity = 1.6 * (1 - dnN); // window daylight (the directional light blocked by solid walls = a dead lamp) synchronized to zero
        lampBack.intensity = 2.8 * dnN; // day off → night full
        lampFront.intensity = 2.2 * dnN;
        lampLight.intensity = 0.275 * dnN;
        lightA.intensity = 0.55 * dnN;
        lightB.intensity = 0.78 * dnN; // Omen desk sphere-lamp point light 0→0.78 (v54.2: 0.6→0.78, +30%)
        lcLight.intensity = 0.4 * dnN; // RGB column soft light
        // Material emissive (device status lights go through stateBind — untouched; the neon stays always-on — untouched)
        matWall.emissiveIntensity = 0.55 - 0.5 * dnN; // v54.1 wall-base light day value 0.45→0.55 (brighter by day) →0.05
        matGlass.emissiveIntensity = 0.35 - 0.32 * dnN; // window self-glow 0.35→0.03 (the window goes black)
        matGlass.opacity = 0.3 + 0.15 * dnN; // 0.3→0.45, darker glass more solid
        matLampShade.emissiveIntensity = 0.4 * dnN; // desk lamp shade 0→0.4
        matLampAShade.emissiveIntensity = 0.5 * dnN; // 0→0.5
        matLampBShade.emissiveIntensity = 1.3 * dnN; // Omen desk sphere-lamp shade 0→1.3 (v54.2: 1.0→1.3, the project owner "brighten it another 30%")
        matAWLidFace.emissiveIntensity = 0.85 * dnN; // Alienware lid light 0→0.85
        matLcGlow.emissiveIntensity = 1.5 * dnN; // RGB marquee 0→1.5
        // Outdoor night scene crossfade (hidden when N<0.02 = zero cost)
        waterNightMat.opacity = dnN;
        waterNight.visible = dnN > 0.02;
        seaGradMat.opacity = 0.25 + 0.5 * (1 - dnN); // v55.8 T06 sea light/dark gradient: day 0.75 → night 0.25 (the day/night difference goes only through opacity, a scalar assignment per frame, zero allocation)
        moonMat.opacity = dnN; // v54.6f the moon billboard syncs with day/night
        moonBill.visible = dnN > 0.02;
        if (moonBill.visible) moonBill.lookAt(camera.position); // the billboard always faces the camera head-on (keeps a true circle even when solo re-aims)
        // v55.8 T12 moon reflection + stars: only scalar opacity/visible/offset writes (zero allocation). The glint phase is taken from dnCyc (20s per loop, divides 80 evenly → wrap at 80s with no jump):
        //   normally dnCyc=tSec%80 is time-driven; when frozen with ?dn= the phase changes with dn (controlled screenshots reproducible, the two phases comparable), without drifting with virtual time.
        moonGlintMat.opacity = 0.35 * dnN;
        moonGlint.visible = dnN > 0.02;
        glintTex.offset.y = (dnCyc % 20) / 20; // +offset.y = the pattern flows toward the texture bottom (the viewer's direction)
        starMat.opacity = dnN;
        starPts.visible = dnN > 0.02;
        winNightMat.opacity = dnN;
        winNight.visible = dnN > 0.02;
        // Window light pool (after v55.8 T16 only the bed-surface decal remains; the original floor decal was removed per the original R2 adjudication — the cast ray is occluded by the bed footboard + long desk): warm day 0.35 → night 0
        winPoolMatD.opacity = 0.35 * (1 - dnN); // v55.8 T09 window-pane light pool: warm day 0.35 → night 0
        winPoolMatN.opacity = 0.18 * dnN; // cold night 0 → 0.18 (dual materials switch only opacity, zero allocation)
        winPools[0].visible = dnN < 0.98; // bed surface, day (after T16 only the two bed-surface meshes remain)
        winPools[1].visible = dnN > 0.02; // bed surface, night
        renderer.render(scene, camera);
        diag.lastFrame = now;
        diag.renderErrs = 0;
      } catch (err) {
        diag.renderErrs++;
        // 3 consecutive render failures: most likely the shadow pass blew up on this GPU → disable shadows to keep the room visible
        if (diag.renderErrs === 3 && diag.shadowOn) {
          diag.shadowOn = false;
          renderer.shadowMap.enabled = false;
          scene.traverse((o) => {
            const m = o as THREE.Mesh;
            if (m.isMesh) {
              const mm = m.material as THREE.Material | THREE.Material[];
              const arr = Array.isArray(mm) ? mm : [mm];
              for (let j = 0; j < arr.length; j++) arr[j].needsUpdate = true;
            }
          });
        }
      }
    };
    raf = requestAnimationFrame(tick);

    // ---- Last line of defense: the context dropped and the driver doesn't restore it (three's internal GL state isn't rebuilt) → automatic counted reload ----
    // Photo evidence (10-29): the DOM is alive (twin-tag visible), the canvas is pure background blue = the WebGL layer is dead.
    // Criteria: after the 15s startup, 8 consecutive seconds without a successful frame, or 50 cumulative render failures. At most 3 reloads within 10 minutes;
    // past the limit it stops and shows a hint (prevents infinite reload loops from burning the GPU). startTs is already declared at the render loop.
    const RLD_KEY = 'hd-twin-rld';
    const doReloadGuarded = () => {
      let stamps: number[] = [];
      try {
        const raw = localStorage.getItem(RLD_KEY);
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) stamps = parsed as number[];
      } catch (e) {
        stamps = [];
      }
      const now = Date.now();
      stamps = stamps.filter((t: number) => now - t < 600000);
      if (stamps.length < 3) {
        stamps.push(now);
        localStorage.setItem(RLD_KEY, JSON.stringify(stamps));
        window.location.reload();
      } else {
        mount.textContent = 'The graphics context was lost. Restart your browser and try again.';
      }
    };
    const watchdog = window.setInterval(() => {
      if (performance.now() - startTs < 15000) return; // exemption during initialization
      if (performance.now() - diag.lastFrame > 8000 || diag.renderErrs > 50) {
        window.clearInterval(watchdog);
        doReloadGuarded();
      }
    }, 2000);

    // Debug exits (for headless scripts / troubleshooting)
    ;(window as unknown as Record<string, unknown>).__twin = { scene, camera, renderer, diag, house };

    return () => {
      cancelAnimationFrame(raf);
      window.clearInterval(watchdog);
      window.removeEventListener('resize', resize);
      renderer.dispose();
      if (renderer.domElement.parentNode === mount) mount.removeChild(renderer.domElement);
    };
  }, []);

  return (
    <div className="twin-stage" ref={mountRef}>
      <div className="twin-tag">L3 TWIN{demo ? ' · Demo Data' : ''}</div>
      <div style={{ position: 'absolute', top: 10, right: 14, zIndex: 20, font: '11px var(--mono, monospace)', color: 'rgba(255,255,255,0.55)', background: 'rgba(0,0,0,0.30)', padding: '3px 8px', borderRadius: 6, pointerEvents: 'none' }}>
        {vp || '…'}
      </div>
    </div>
  );
}