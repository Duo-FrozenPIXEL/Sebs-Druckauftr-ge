import * as THREE from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

/** Liest STL oder OBJ und liefert eine zentrierte Geometrie (Z = oben, wie in Blender). */
export function parseModel(buffer, fileName) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  let geo;
  if (ext === 'obj') {
    const text = new TextDecoder().decode(buffer);
    const verts = [], out = [];
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('v ')) verts.push(line.trim().split(/\s+/).slice(1, 4).map(Number));
      else if (line.startsWith('f ')) {
        const idx = line.trim().split(/\s+/).slice(1).map((t) => {
          const i = parseInt(t, 10);
          return i < 0 ? verts.length + i : i - 1;
        });
        for (let i = 1; i + 1 < idx.length; i++)
          for (const j of [idx[0], idx[i], idx[i + 1]]) { const v = verts[j]; if (v) out.push(v[0], v[1], v[2]); }
      }
    }
    if (!out.length) throw new Error('Keine Dreiecke in der OBJ-Datei gefunden.');
    geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(out, 3));
  } else {
    geo = new STLLoader().parse(buffer);
  }
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  const size = new THREE.Vector3();
  geo.boundingBox.getSize(size);
  const c = new THREE.Vector3();
  geo.boundingBox.getCenter(c);
  geo.translate(-c.x, -c.y, -c.z);
  geo.computeBoundingSphere();
  return { geometry: geo, size: [size.x, size.y, size.z] };
}

const material = () => new THREE.MeshStandardMaterial({ color: 0xf26a1b, roughness: 0.55, metalness: 0.05 });

function lights(scene) {
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.1));
  const d = new THREE.DirectionalLight(0xffffff, 1.6);
  d.position.set(1, -1.4, 2);
  scene.add(d);
  const d2 = new THREE.DirectionalLight(0xffffff, 0.6);
  d2.position.set(-1.5, 1, 0.5);
  scene.add(d2);
}

/** Großes, frei drehbares Modell (Assistent). */
export class Preview {
  constructor(container) {
    this.container = container;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 5000);
    this.camera.up.set(0, 0, 1);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    lights(this.scene);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.autoRotate = true;
    this.controls.autoRotateSpeed = 2;
    this.controls.addEventListener('start', () => (this.controls.autoRotate = false));
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    this.resize();
    this.alive = true;
    const loop = () => {
      if (!this.alive) return;
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      requestAnimationFrame(loop);
    };
    loop();
  }
  setGeometry(geo) {
    if (this.mesh) { this.scene.remove(this.mesh); this.mesh.geometry.dispose(); }
    this.mesh = new THREE.Mesh(geo, material());
    this.scene.add(this.mesh);
    const r = geo.boundingSphere.radius;
    const dist = r / Math.sin((this.camera.fov * Math.PI) / 360) * 1.05;
    this.camera.position.set(dist * 0.7, -dist * 0.7, dist * 0.55);
    this.controls.target.set(0, 0, 0);
    this.camera.near = r / 50; this.camera.far = dist * 10;
    this.camera.updateProjectionMatrix();
    this.controls.autoRotate = true;
  }
  resize() {
    const w = this.container.clientWidth || 300, h = this.container.clientHeight || 200;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }
  destroy() {
    this.alive = false;
    this.ro.disconnect();
    if (this.mesh) this.mesh.geometry.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

/* ---- Tabellen-Vorschau: ein gemeinsamer Renderer, je Zeile eine 2D-Fläche ---- */
let shared;
function getShared() {
  if (shared) return shared;
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(150, 112, false);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 150 / 112, 0.1, 5000);
  camera.up.set(0, 0, 1);
  lights(scene);
  shared = { renderer, scene, camera, mesh: null };
  return shared;
}

/** Drehbare Mini-Vorschau auf einem normalen <canvas>. Ziehen mit Maus/Finger dreht das Modell. */
export class Thumb {
  constructor(canvas, loadBuffer, fileName) {
    this.canvas = canvas;
    canvas.width = 150 * Math.min(devicePixelRatio, 2);
    canvas.height = 112 * Math.min(devicePixelRatio, 2);
    this.ctx = canvas.getContext('2d');
    this.az = 0.8; this.el = 0.5;
    this.state = 'idle';
    this.loadBuffer = loadBuffer; this.fileName = fileName;
    this.drawText('…');
    const io = new IntersectionObserver((e) => {
      if (e[0].isIntersecting && this.state === 'idle') { this.state = 'loading'; this.load(); io.disconnect(); }
    });
    io.observe(canvas);
    let drag = null;
    canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', (e) => {
      if (!drag || !this.geo) return;
      this.az -= (e.clientX - drag.x) * 0.012;
      this.el = Math.max(-1.45, Math.min(1.45, this.el + (e.clientY - drag.y) * 0.012));
      drag = { x: e.clientX, y: e.clientY };
      this.render();
    });
    const end = () => (drag = null);
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
  }
  drawText(t) {
    const { ctx, canvas } = this;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#8a93a3'; ctx.font = '14px system-ui'; ctx.textAlign = 'center';
    ctx.fillText(t, canvas.width / 2, canvas.height / 2);
  }
  async load() {
    try {
      const buf = await this.loadBuffer();
      this.geo = parseModel(buf, this.fileName).geometry;
      this.render();
    } catch { this.drawText('Keine Vorschau'); }
  }
  render() {
    const s = getShared();
    if (s.mesh) s.scene.remove(s.mesh);
    s.mesh = new THREE.Mesh(this.geo, material());
    s.scene.add(s.mesh);
    const r = this.geo.boundingSphere.radius;
    const dist = r / Math.sin((s.camera.fov * Math.PI) / 360) * 1.1;
    s.camera.position.set(
      dist * Math.cos(this.el) * Math.cos(this.az),
      dist * Math.cos(this.el) * Math.sin(this.az),
      dist * Math.sin(this.el));
    s.camera.near = r / 50; s.camera.far = dist * 10;
    s.camera.updateProjectionMatrix();
    s.camera.lookAt(0, 0, 0);
    s.renderer.render(s.scene, s.camera);
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.ctx.drawImage(s.renderer.domElement, 0, 0, this.canvas.width, this.canvas.height);
  }
}
