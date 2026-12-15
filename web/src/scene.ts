import * as THREE from "three";
import * as sfx from "./sfx";

export const ROWS = 8;
const ROW_GAP = 3;
const PANEL = 2.2;
const SIDE_X = [-1.4, 1.4];
const START_Z = 3;
const FINISH_Z = -(ROWS + 1) * ROW_GAP - 2;

export type PanelState = "unknown" | "safe" | "unsafe" | "broken";

export const rowZ = (row: number) => -(row + 1) * ROW_GAP;

/** Deterministic colours per address so a player looks the same for everyone. */
export function colorsFor(addr: string) {
  let h = 0;
  for (let i = 2; i < addr.length; i++) h = (h * 31 + addr.charCodeAt(i)) >>> 0;
  const shirts = ["#ff8a3d", "#4cc3ff", "#ffd23f", "#b388ff", "#ff6fa8", "#5fe3a1", "#ff5d5d", "#6c8cff"];
  const pants = ["#2d3a8c", "#3b2f2f", "#1f5f5b", "#4a2c6b", "#2b2b3a"];
  const skins = ["#f6d1a8", "#e0ac7e", "#c68a5a", "#8d5a3b", "#ffe0bd"];
  return {
    shirt: shirts[h % shirts.length],
    pants: pants[(h >>> 4) % pants.length],
    skin: skins[(h >>> 8) % skins.length],
    jitter: (((h >>> 12) % 100) / 100 - 0.5) * 0.9,
    jitterZ: (((h >>> 18) % 100) / 100 - 0.5) * 0.9,
  };
}

// ------------------------------------------------------------------ avatar

type AvatarMode = "idle" | "jump" | "hover" | "fall" | "ghost" | "cheer";

class Avatar {
  group = new THREE.Group();
  body = new THREE.Group();
  private armL: THREE.Mesh;
  private armR: THREE.Mesh;
  private legL: THREE.Mesh;
  private legR: THREE.Mesh;
  private mats: THREE.MeshStandardMaterial[] = [];
  mode: AvatarMode = "idle";
  private t = 0;
  private from = new THREE.Vector3();
  private to = new THREE.Vector3();
  private jumpDur = 0.65;
  private onArrive?: () => void;
  private vel = new THREE.Vector3();
  private spin = new THREE.Vector3();
  private phase = Math.random() * 10;
  ghostBase = new THREE.Vector3();
  tag?: THREE.Sprite;

  constructor(public addr: string, label: string, isMe: boolean) {
    const c = colorsFor(addr);
    const box = (w: number, h: number, d: number, color: string) => {
      const m = new THREE.MeshStandardMaterial({ color, roughness: 0.75, transparent: true });
      this.mats.push(m);
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
      mesh.castShadow = true;
      return mesh;
    };
    const torso = box(0.8, 0.8, 0.42, c.shirt);
    torso.position.y = 1.1;
    const head = box(0.56, 0.56, 0.56, c.skin);
    head.position.y = 1.82;
    const eyeMat = new THREE.MeshBasicMaterial({ color: "#1e1538" });
    for (const x of [-0.12, 0.12]) {
      const eye = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.12, 0.02), eyeMat);
      eye.position.set(x, 1.86, -0.29);
      this.body.add(eye);
    }
    this.armL = box(0.26, 0.76, 0.3, c.skin);
    this.armR = box(0.26, 0.76, 0.3, c.skin);
    for (const [arm, x] of [
      [this.armL, -0.54],
      [this.armR, 0.54],
    ] as const) {
      arm.geometry.translate(0, -0.33, 0);
      arm.position.set(x, 1.45, 0);
    }
    this.legL = box(0.36, 0.7, 0.36, c.pants);
    this.legR = box(0.36, 0.7, 0.36, c.pants);
    for (const [leg, x] of [
      [this.legL, -0.2],
      [this.legR, 0.2],
    ] as const) {
      leg.geometry.translate(0, -0.35, 0);
      leg.position.set(x, 0.7, 0);
    }
    this.body.add(torso, head, this.armL, this.armR, this.legL, this.legR);
    this.group.add(this.body);
    this.setLabel(label, isMe);
  }

  private label = "";
  setLabel(text: string, isMe: boolean) {
    if (text === this.label) return;
    this.label = text;
    const old = this.tag;
    this.tag = makeTag(text, isMe);
    this.tag.position.y = 2.6;
    if (old) {
      this.tag.material.opacity = old.material.opacity;
      this.tag.scale.copy(old.scale);
      this.group.remove(old);
      old.material.map?.dispose();
      old.material.dispose();
    }
    this.group.add(this.tag);
  }

  private faded = false;
  /** Other players between the camera and you turn see-through so they don't block the view. */
  fadeNearCamera(cam: THREE.Vector3) {
    if (this.mode === "ghost" || !this.group.visible) return;
    const near = this.group.position.distanceTo(cam) < 9;
    if (near === this.faded) return;
    this.faded = near;
    this.setOpacity(near ? 0.3 : 1);
    if (this.tag) this.tag.material.opacity = near ? 0.35 : 1;
  }

  setOpacity(o: number) {
    for (const m of this.mats) {
      m.opacity = o;
      m.depthWrite = o > 0.9;
    }
  }

  place(p: THREE.Vector3) {
    this.group.position.copy(p);
    this.group.visible = true;
    this.mode = "idle";
    this.body.rotation.set(0, 0, 0);
    this.setOpacity(1);
    this.faded = false;
  }

  jumpTo(p: THREE.Vector3, then: AvatarMode = "idle", onArrive?: () => void, dur = 0.65) {
    this.group.visible = true;
    this.jumpDur = dur;
    this.from.copy(this.group.position);
    this.to.copy(p);
    this.t = 0;
    this.mode = "jump";
    this.onArrive = () => {
      this.mode = then;
      this.t = 0;
      onArrive?.();
    };
  }

  hoverAt(p: THREE.Vector3) {
    this.group.position.copy(p);
    this.mode = "hover";
  }

  fall() {
    this.mode = "fall";
    this.vel.set((Math.random() - 0.5) * 1.5, 1.5, (Math.random() - 0.5) * 1.5);
    this.spin.set(Math.random() * 3 + 1, Math.random() * 2, Math.random() * 3);
  }

  ghost(p: THREE.Vector3) {
    this.ghostBase.copy(p);
    this.group.position.copy(p);
    this.body.rotation.set(0.25, 0, 0.15);
    this.mode = "ghost";
    this.setOpacity(0.32);
    if (this.tag) {
      this.tag.material.opacity = 0.45;
      this.tag.scale.set(1.8, 0.45, 1);
    }
  }

  cheer() {
    this.mode = "cheer";
  }

  update(dt: number, time: number) {
    const s = Math.sin(time * 3 + this.phase);
    switch (this.mode) {
      case "idle":
        this.body.position.y = Math.abs(s) * 0.04;
        this.armL.rotation.x = s * 0.08;
        this.armR.rotation.x = -s * 0.08;
        this.legL.rotation.x = this.legR.rotation.x = 0;
        break;
      case "jump": {
        this.t = Math.min(1, this.t + dt / this.jumpDur);
        const k = this.t;
        this.group.position.lerpVectors(this.from, this.to, k);
        this.group.position.y += Math.sin(Math.PI * k) * 1.6;
        this.armL.rotation.x = this.armR.rotation.x = -2.6 * Math.sin(Math.PI * k);
        this.legL.rotation.x = 0.6 * Math.sin(Math.PI * k);
        this.legR.rotation.x = -0.4 * Math.sin(Math.PI * k);
        if (k >= 1) this.onArrive?.();
        break;
      }
      case "hover":
        // Balanced on a creaking panel, arms out.
        this.body.position.y = 0.02 + Math.abs(Math.sin(time * 9)) * 0.03;
        this.body.rotation.z = Math.sin(time * 5) * 0.08;
        this.armL.rotation.z = -1.2 + Math.sin(time * 6) * 0.15;
        this.armR.rotation.z = 1.2 - Math.sin(time * 6) * 0.15;
        break;
      case "fall":
        this.vel.y -= 22 * dt;
        this.group.position.addScaledVector(this.vel, dt);
        this.body.rotation.x += this.spin.x * dt;
        this.body.rotation.y += this.spin.y * dt;
        this.body.rotation.z += this.spin.z * dt;
        this.armL.rotation.x = this.armR.rotation.x = -2.8;
        break;
      case "ghost":
        this.group.position.y = this.ghostBase.y + Math.sin(time * 1.4 + this.phase) * 0.25;
        break;
      case "cheer":
        this.body.position.y = Math.abs(Math.sin(time * 8)) * 0.5;
        this.armL.rotation.z = -2.6;
        this.armR.rotation.z = 2.6;
        break;
    }
    if (this.mode !== "hover" && this.mode !== "cheer") {
      this.armL.rotation.z = THREE.MathUtils.lerp(this.armL.rotation.z, 0, 0.2);
      this.armR.rotation.z = THREE.MathUtils.lerp(this.armR.rotation.z, 0, 0.2);
      if (this.mode !== "fall" && this.mode !== "ghost") this.body.rotation.z = 0;
    }
  }

  dispose() {
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      m.geometry?.dispose();
    });
  }
}

function makeTag(text: string, isMe: boolean) {
  const c = document.createElement("canvas");
  c.width = 256;
  c.height = 64;
  const g = c.getContext("2d")!;
  g.font = "600 30px Rubik, sans-serif";
  const w = Math.min(240, g.measureText(text).width + 30);
  const x = (256 - w) / 2;
  g.fillStyle = isMe ? "#f59e62" : "#fff4e3";
  g.strokeStyle = "#1e1538";
  g.lineWidth = 5;
  g.beginPath();
  g.roundRect(x, 8, w, 48, 14);
  g.fill();
  g.stroke();
  g.fillStyle = "#1e1538";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(text, 128, 33);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  s.scale.set(2.4, 0.6, 1);
  s.renderOrder = 10;
  return s;
}

// ------------------------------------------------------------------ glass

function crackTexture() {
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  g.strokeStyle = "rgba(255,255,255,0.95)";
  g.lineCap = "round";
  const cx = 128 + (Math.random() - 0.5) * 60;
  const cy = 128 + (Math.random() - 0.5) * 60;
  for (let i = 0; i < 11; i++) {
    let x = cx;
    let y = cy;
    let a = (i / 11) * Math.PI * 2 + Math.random() * 0.4;
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(x, y);
    for (let s = 0; s < 7; s++) {
      a += (Math.random() - 0.5) * 0.7;
      x += Math.cos(a) * 22;
      y += Math.sin(a) * 22;
      g.lineTo(x, y);
      g.lineWidth = Math.max(1, 3 - s * 0.4);
    }
    g.stroke();
  }
  for (let r = 18; r < 120; r += 34) {
    g.lineWidth = 1.5;
    g.beginPath();
    for (let a = 0; a <= Math.PI * 2 + 0.01; a += Math.PI / 6) {
      const rr = r + (Math.random() - 0.5) * 10;
      const px = cx + Math.cos(a) * rr;
      const py = cy + Math.sin(a) * rr;
      if (a === 0) g.moveTo(px, py);
      else g.lineTo(px, py);
    }
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

class GlassPanel {
  group = new THREE.Group();
  glass: THREE.Mesh;
  private mat: THREE.MeshPhysicalMaterial;
  private edges: THREE.LineSegments;
  private edgeMat: THREE.LineBasicMaterial;
  private crack: THREE.Mesh;
  private crackMat: THREE.MeshBasicMaterial;
  private stubs = new THREE.Group();
  state: PanelState = "unknown";
  hovered = false;
  selected = false;
  scouted = false;
  crackLevel = 0;

  constructor(public row: number, public side: number) {
    this.mat = new THREE.MeshPhysicalMaterial({
      color: "#a8ecf7",
      transparent: true,
      opacity: 0.42,
      roughness: 0.05,
      metalness: 0,
      clearcoat: 1,
      emissive: new THREE.Color("#000000"),
    });
    this.glass = new THREE.Mesh(new THREE.BoxGeometry(PANEL, 0.12, PANEL), this.mat);
    this.glass.position.y = -0.06;
    this.glass.receiveShadow = true;
    this.glass.userData.panel = this;
    this.edgeMat = new THREE.LineBasicMaterial({ color: "#e6fbff", transparent: true, opacity: 0.9 });
    this.edges = new THREE.LineSegments(new THREE.EdgesGeometry(this.glass.geometry), this.edgeMat);
    this.edges.position.copy(this.glass.position);
    this.crackMat = new THREE.MeshBasicMaterial({ map: crackTexture(), transparent: true, opacity: 0, depthWrite: false });
    this.crack = new THREE.Mesh(new THREE.PlaneGeometry(PANEL, PANEL), this.crackMat);
    this.crack.rotation.x = -Math.PI / 2;
    this.crack.position.y = 0.005;
    // Jagged leftovers in the frame once the glass is gone.
    const stubMat = new THREE.MeshPhysicalMaterial({ color: "#a8ecf7", transparent: true, opacity: 0.5 });
    for (let i = 0; i < 9; i++) {
      const s = new THREE.Mesh(new THREE.BoxGeometry(0.2 + Math.random() * 0.4, 0.1, 0.15 + Math.random() * 0.3), stubMat);
      const edge = i % 4;
      const along = (Math.random() - 0.5) * (PANEL - 0.4);
      const off = PANEL / 2 - 0.12;
      s.position.set(edge < 2 ? along : edge === 2 ? -off : off, -0.06, edge < 2 ? (edge === 0 ? -off : off) : along);
      s.rotation.y = Math.random();
      this.stubs.add(s);
    }
    this.stubs.visible = false;
    this.group.add(this.glass, this.edges, this.crack, this.stubs);
    this.group.position.set(SIDE_X[side], 0, rowZ(row));
  }

  setState(s: PanelState) {
    this.state = s;
    this.glass.visible = this.edges.visible = s !== "broken";
    this.stubs.visible = s === "broken";
    this.refresh();
  }

  refresh() {
    const s = this.state;
    const color = s === "safe" ? "#9ff2c8" : s === "unsafe" ? "#ff9aa8" : "#a8ecf7";
    this.mat.color.set(color);
    this.mat.opacity = s === "unknown" ? 0.42 : 0.55;
    const scoutGlow = this.scouted && s === "unknown";
    const edge =
      this.hovered || this.selected
        ? "#f59e62"
        : scoutGlow
          ? "#ffd23f"
          : s === "safe"
            ? "#7ce3b1"
            : s === "unsafe"
              ? "#ff5d73"
              : "#e6fbff";
    this.edgeMat.color.set(edge);
    this.mat.emissive.set(
      this.selected ? "#f59e62" : this.hovered ? "#7a4a2a" : scoutGlow ? "#5a4a10" : s === "safe" ? "#164a33" : "#000000",
    );
    this.mat.emissiveIntensity = this.selected ? 0.55 : 0.6;
    this.crackMat.opacity = s === "unsafe" ? 0.75 : this.crackLevel;
  }

  setCrack(level: number) {
    this.crackLevel = level;
    this.refresh();
  }
}

// ------------------------------------------------------------------ shards & confetti

type Particle = { mesh: THREE.Mesh; vel: THREE.Vector3; spin: THREE.Vector3; life: number };

// ------------------------------------------------------------------ world

export class World {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(55, 1, 0.1, 900);
  private clock = new THREE.Clock();
  private panels: GlassPanel[][] = [];
  private avatars = new Map<string, Avatar>();
  private ghosts = new Map<string, Avatar>();
  private scoutMarker: THREE.Mesh;
  me?: Avatar;
  meAddr?: string;
  private particles: Particle[] = [];
  private raycaster = new THREE.Raycaster();
  private pointer = new THREE.Vector2(9, 9);
  private parallax = new THREE.Vector2();
  private choosableRow: number | null = null;
  private onPick?: (side: number) => void;
  private camTarget = new THREE.Vector3(0, 0, -12);
  private camPos = new THREE.Vector3(10, 10, 12);
  private camLook = new THREE.Vector3(0, 0, -12);
  private follow?: Avatar;
  private rocks!: THREE.InstancedMesh;
  private rockData: { p: THREE.Vector3; s: number; ph: number }[] = [];
  private shardGeo = new THREE.BoxGeometry(0.28, 0.06, 0.28);
  private shardMat = new THREE.MeshPhysicalMaterial({ color: "#c9f5fc", transparent: true, opacity: 0.8, roughness: 0.05 });
  private gateLight!: THREE.PointLight;
  private reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.scene.fog = new THREE.FogExp2("#4a3170", 0.0125);

    this.buildSky();
    this.buildLights();
    this.buildPlatforms();
    this.buildBridge();
    this.buildRocks();
    this.scoutMarker = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.32),
      new THREE.MeshStandardMaterial({ color: "#ffd23f", emissive: "#ffb800", emissiveIntensity: 0.9 }),
    );
    this.scoutMarker.visible = false;
    this.scene.add(this.scoutMarker);

    addEventListener("resize", () => this.resize());
    canvas.addEventListener("pointermove", (e) => {
      this.pointer.set((e.clientX / innerWidth) * 2 - 1, -(e.clientY / innerHeight) * 2 + 1);
      this.parallax.set(this.pointer.x, this.pointer.y);
    });
    canvas.addEventListener("click", () => {
      const p = this.hoveredPanel();
      if (p && this.onPick) this.onPick(p.side);
    });
    this.resize();
    this.renderer.setAnimationLoop(() => this.tick());
  }

  private resize() {
    this.renderer.setSize(innerWidth, innerHeight, false);
    this.camera.aspect = innerWidth / innerHeight;
    this.camera.updateProjectionMatrix();
  }

  // -------------------------------------------------------------- build

  private buildSky() {
    const geo = new THREE.SphereGeometry(500, 32, 16);
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        top: { value: new THREE.Color("#140c33") },
        mid: { value: new THREE.Color("#4a3170") },
        horizon: { value: new THREE.Color("#f59e62") },
        abyss: { value: new THREE.Color("#0d0820") },
      },
      vertexShader: `varying vec3 vP; void main(){ vP = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
      fragmentShader: `uniform vec3 top; uniform vec3 mid; uniform vec3 horizon; uniform vec3 abyss; varying vec3 vP;
        void main(){
          float y = vP.y;
          float glow = pow(max(0.0, -vP.z), 3.0);
          vec3 c = y > 0.0 ? mix(mix(mid, horizon, glow*0.85), top, smoothstep(0.0, 0.55, y)) : mix(mix(mid, horizon, glow*0.6), abyss, smoothstep(0.0, 0.35, -y));
          gl_FragColor = vec4(c, 1.0);
        }`,
    });
    this.scene.add(new THREE.Mesh(geo, mat));

    // Low sun behind the finish gate.
    const sun = new THREE.Mesh(
      new THREE.CircleGeometry(38, 48),
      new THREE.MeshBasicMaterial({ color: "#ffc58f", fog: false, transparent: true, opacity: 0.85 }),
    );
    sun.position.set(0, 8, -420);
    this.scene.add(sun);

    // A few stars.
    const starGeo = new THREE.BufferGeometry();
    const pts: number[] = [];
    for (let i = 0; i < 500; i++) {
      const v = new THREE.Vector3().randomDirection();
      if (v.y < 0.15) v.y = Math.abs(v.y) + 0.15;
      pts.push(v.x * 450, v.y * 450, v.z * 450);
    }
    starGeo.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
    this.scene.add(new THREE.Points(starGeo, new THREE.PointsMaterial({ color: "#fff4e3", size: 1.4, fog: false, transparent: true, opacity: 0.7 })));
  }

  private buildLights() {
    this.scene.add(new THREE.HemisphereLight("#b7a6ff", "#1a1030", 1.1));
    const sun = new THREE.DirectionalLight("#ffc08a", 2.2);
    sun.position.set(-12, 22, -40);
    sun.target.position.set(0, 0, -10);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = sun.shadow.camera;
    sc.left = -20;
    sc.right = 20;
    sc.top = 30;
    sc.bottom = -30;
    sc.far = 120;
    this.scene.add(sun, sun.target);
    const fill = new THREE.DirectionalLight("#7f6bff", 0.6);
    fill.position.set(15, 10, 20);
    this.scene.add(fill);
  }

  private stoneMat = new THREE.MeshStandardMaterial({ color: "#6b5a8e", roughness: 0.95 });
  private stoneDark = new THREE.MeshStandardMaterial({ color: "#4a3d68", roughness: 0.95 });
  private ironMat = new THREE.MeshStandardMaterial({ color: "#2a2340", roughness: 0.5, metalness: 0.6 });

  private voxelPlatform(z: number) {
    const g = new THREE.Group();
    const top = new THREE.Mesh(new THREE.BoxGeometry(8, 1.2, 5.5), this.stoneMat);
    top.position.y = -0.6;
    top.receiveShadow = true;
    g.add(top);
    // Stepped voxel underside down into the abyss.
    for (let i = 1; i < 9; i++) {
      const w = 7.5 - i * 0.55;
      const block = new THREE.Mesh(new THREE.BoxGeometry(w, 3, 5 - i * 0.3), i % 2 ? this.stoneDark : this.stoneMat);
      block.position.set(Math.sin(i * 1.7) * 0.4, -1.2 - i * 3 + 1.5, Math.cos(i * 1.3) * 0.3);
      g.add(block);
    }
    // Edge blocks for a chunky silhouette.
    for (let i = 0; i < 10; i++) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.5 + Math.random() * 0.5, 0.8), this.stoneDark);
      const onLeft = i < 5;
      b.position.set(onLeft ? -3.6 : 3.6, 0.2, -2.2 + (i % 5) * 1.1);
      b.castShadow = true;
      g.add(b);
    }
    g.position.z = z;
    this.scene.add(g);
    return g;
  }

  private buildPlatforms() {
    this.voxelPlatform(START_Z);
    this.voxelPlatform(FINISH_Z);

    // Finish gate.
    const gate = new THREE.Group();
    const glow = new THREE.MeshStandardMaterial({ color: "#f59e62", emissive: "#f59e62", emissiveIntensity: 1.4 });
    for (const x of [-3, 3]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.8, 5, 0.8), this.stoneDark);
      post.position.set(x, 2.5, 0);
      post.castShadow = true;
      gate.add(post);
    }
    const lintel = new THREE.Mesh(new THREE.BoxGeometry(7.6, 0.8, 0.9), this.stoneDark);
    lintel.position.y = 5.2;
    gate.add(lintel);
    const strip = new THREE.Mesh(new THREE.BoxGeometry(5.2, 0.25, 0.95), glow);
    strip.position.y = 4.7;
    gate.add(strip);
    gate.position.z = FINISH_Z - 1.5;
    this.gateLight = new THREE.PointLight("#ffb070", 30, 18, 2);
    this.gateLight.position.set(0, 4, FINISH_Z);
    this.scene.add(gate, this.gateLight);
  }

  private buildBridge() {
    const length = Math.abs(FINISH_Z - START_Z) - 5.5;
    const midZ = (START_Z + FINISH_Z) / 2;
    for (const x of [-2.65, 0, 2.65]) {
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, length), this.ironMat);
      rail.position.set(x, -0.2, midZ);
      rail.castShadow = true;
      this.scene.add(rail);
      // Hanging cables to sell the height.
      if (x !== 0) {
        const cable = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, length), this.ironMat);
        cable.position.set(x, 1.4, midZ);
        this.scene.add(cable);
      }
    }
    for (let r = 0; r <= ROWS; r++) {
      const z = rowZ(r) + ROW_GAP / 2;
      const beam = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.25, 0.3), this.ironMat);
      beam.position.set(0, -0.2, z);
      this.scene.add(beam);
      for (const x of [-2.65, 2.65]) {
        const post = new THREE.Mesh(new THREE.BoxGeometry(0.2, 1.6, 0.2), this.ironMat);
        post.position.set(x, 0.6, z);
        this.scene.add(post);
      }
    }
    for (let r = 0; r < ROWS; r++) {
      const row: GlassPanel[] = [];
      for (const side of [0, 1]) {
        const p = new GlassPanel(r, side);
        this.scene.add(p.group);
        row.push(p);
      }
      this.panels.push(row);
    }
  }

  private buildRocks() {
    const n = 140;
    this.rocks = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), this.stoneDark, n);
    for (let i = 0; i < n; i++) {
      let x = (Math.random() - 0.5) * 160;
      if (Math.abs(x) < 8) x += Math.sign(x || 1) * 10;
      const p = new THREE.Vector3(x, -6 - Math.random() * 50, 30 - Math.random() * 140);
      this.rockData.push({ p, s: 0.6 + Math.random() * 3.2, ph: Math.random() * 10 });
    }
    this.scene.add(this.rocks);
  }

  // -------------------------------------------------------------- state from chain

  /** Outcomes we already know from a decryption but that are not settled onchain yet. */
  private overrides = new Map<string, PanelState>();

  setOverride(row: number, side: number, s: PanelState) {
    this.overrides.set(`${row}:${side}`, s);
  }

  setBridge(revealedMask: number, safeBits: number, brokenPanels: Set<string>, newBridge = false) {
    if (newBridge) this.overrides.clear();
    for (let r = 0; r < ROWS; r++) {
      const revealed = (revealedMask >> r) & 1;
      const safe = (safeBits >> r) & 1;
      for (const side of [0, 1]) {
        const key = `${r}:${side}`;
        const p = this.panels[r][side];
        let s: PanelState = "unknown";
        if (revealed) s = side === safe ? "safe" : brokenPanels.has(key) ? "broken" : "unsafe";
        const o = this.overrides.get(key);
        if (o && (s === "unknown" || (o === "broken" && s === "unsafe"))) s = o;
        else if (revealed) this.overrides.delete(key);
        if (p.state !== s) p.setState(s);
      }
    }
  }

  /** Where a runner stands given the next row they will step onto. */
  standPoint(addr: string, row: number, safeBits: number) {
    const c = colorsFor(addr);
    if (row <= 0) return new THREE.Vector3(c.jitter * 5, 0, START_Z + 0.5 + c.jitterZ * 2.5);
    if (row >= ROWS) return new THREE.Vector3(c.jitter * 4, 0, FINISH_Z + 0.5 + c.jitterZ * 2);
    const side = (safeBits >> (row - 1)) & 1;
    return new THREE.Vector3(SIDE_X[side] + c.jitter * 0.9, 0, rowZ(row - 1) + c.jitterZ * 0.9);
  }

  panelPoint(row: number, side: number) {
    return new THREE.Vector3(SIDE_X[side], 0, rowZ(row));
  }

  private avatar(addr: string, label: string, isMe: boolean) {
    const key = addr.toLowerCase();
    let a = this.avatars.get(key);
    if (!a) {
      a = new Avatar(addr, label, isMe);
      this.avatars.set(key, a);
      this.scene.add(a.group);
    }
    return a;
  }

  setMe(addr?: string, name = "you") {
    this.meAddr = addr?.toLowerCase();
    if (addr) {
      this.me = this.avatar(addr, name, true);
      this.me.setLabel(name, true);
    }
  }

  /** Sync every runner except the local player, whose animation is driven by the game. */
  syncRunners(
    runners: { player: string; row: number; alive: boolean; pending: boolean; pendingSide: number }[],
    safeBits: number,
    label: (a: string) => string,
  ) {
    const seen = new Set<string>();
    for (const r of runners) {
      const key = r.player.toLowerCase();
      seen.add(key);
      if (key === this.meAddr) continue;
      const a = this.avatar(r.player, label(r.player), false);
      a.setLabel(label(r.player), false);
      const busy = a.mode === "jump" || a.mode === "fall";
      if (busy) continue;
      if (!r.alive) {
        // The fall itself is drawn as a ghost from the bridge's fall records.
        a.group.visible = false;
      } else if (r.pending) {
        const target = this.panelPoint(r.pending ? r.row : r.row, r.pendingSide);
        if (a.mode !== "hover") a.jumpTo(target, "hover");
        this.panels[r.row]?.[r.pendingSide]?.setCrack(0.35);
      } else {
        const p = this.standPoint(r.player, r.row, safeBits);
        if (a.group.position.distanceTo(p) > 0.05) {
          if (a.mode === "idle" && a.group.position.lengthSq() > 0 && a.group.position.distanceTo(p) < 5) a.jumpTo(p);
          else a.place(p);
        }
        if (r.row >= ROWS) a.cheer();
      }
    }
    for (const [key, a] of this.avatars) {
      if (key === this.meAddr || seen.has(key)) continue;
      this.scene.remove(a.group);
      a.dispose();
      this.avatars.delete(key);
    }
  }

  /** One ghost under every panel someone fell through on this bridge. They stay until the bridge closes. */
  syncGhosts(bridgeId: bigint, falls: { player: string; row: number; side: number }[], label: (a: string) => string) {
    const keep = new Set<string>();
    const recent = falls.map((f, i) => ({ ...f, i })).slice(-30);
    for (const f of recent) {
      const key = `${bridgeId}:${f.i}`;
      keep.add(key);
      if (this.ghosts.has(key)) continue;
      // Let a live fall animation finish before its ghost appears.
      const live = f.player.toLowerCase() === this.meAddr ? this.me : this.avatars.get(f.player.toLowerCase());
      if (live?.mode === "fall") continue;
      const g = new Avatar(f.player, label(f.player), false);
      const c = colorsFor(f.player);
      const p = this.panelPoint(f.row, f.side);
      p.x += c.jitter * 0.8;
      p.z += c.jitterZ * 0.8;
      p.y = -3.2 - (f.i % 3) * 0.5;
      g.ghost(p);
      this.ghosts.set(key, g);
      this.scene.add(g.group);
    }
    for (const [key, g] of this.ghosts) {
      if (keep.has(key)) continue;
      this.scene.remove(g.group);
      g.dispose();
      this.ghosts.delete(key);
    }
  }

  /** Mark the safe panel the local player scouted privately. Only drawn in this browser. */
  setScout(row: number | null, side: number | null) {
    for (const r of this.panels)
      for (const p of r) {
        const on = p.row === row && p.side === side;
        if (p.scouted !== on) {
          p.scouted = on;
          p.refresh();
        }
      }
    const show = row !== null && side !== null && this.panels[row][side].state === "unknown";
    this.scoutMarker.visible = show;
    if (show) this.scoutMarker.position.set(SIDE_X[side!], 1.4, rowZ(row!));
  }

  resetCracks() {
    for (const row of this.panels) for (const p of row) p.setCrack(0);
  }

  // -------------------------------------------------------------- local player choreography

  placeMe(row: number, safeBits: number) {
    if (!this.me || !this.meAddr) return;
    const p = row <= 0 ? new THREE.Vector3(0, 0, START_Z - 1.6) : this.standPoint(this.meAddr, row, safeBits);
    if (row > 0 && row < ROWS) p.set(SIDE_X[(safeBits >> (row - 1)) & 1], 0, rowZ(row - 1));
    if (this.me.mode === "idle" && this.me.group.visible && this.me.group.position.distanceTo(p) < 0.01) return;
    this.me.place(p);
    if (row >= ROWS) this.me.cheer();
  }

  hideMe() {
    if (!this.me) return;
    this.me.mode = "idle";
    this.me.group.visible = false;
  }

  /** Hop across known rows `from`..`to-1` on their safe panels, then onto the far platform if `to` is the end. */
  async walkMe(from: number, to: number, safeBits: number) {
    if (!this.me) return;
    for (let r = from; r < to; r++) {
      const p = this.panelPoint(r, (safeBits >> r) & 1);
      await new Promise<void>((res) => this.me!.jumpTo(p, "idle", res, 0.42));
      sfx.land();
    }
    if (to >= ROWS && this.meAddr) {
      await new Promise<void>((res) => this.me!.jumpTo(this.standPoint(this.meAddr!, ROWS, 0), "cheer", res, 0.6));
    }
  }

  /** Jump onto a panel and stay balanced there until the outcome is known. */
  jumpMe(row: number, side: number): Promise<void> {
    return new Promise((resolve) => {
      if (!this.me) return resolve();
      sfx.jump();
      const p = this.panelPoint(row, side);
      this.me.jumpTo(p, "hover", () => {
        this.panels[row][side].setCrack(0.25);
        resolve();
      });
    });
  }

  setCrack(row: number, side: number, level: number) {
    this.panels[row]?.[side]?.setCrack(level);
  }

  landMe() {
    if (this.me) this.me.mode = "idle";
    sfx.land();
  }

  shatter(row: number, side: number, who?: string) {
    const panel = this.panels[row][side];
    this.setOverride(row, side, "broken");
    this.setOverride(row, side ^ 1, "safe");
    panel.setState("broken");
    this.panels[row][side ^ 1].setState("safe");
    sfx.shatter();
    const origin = panel.group.position;
    for (let i = 0; i < (this.reduceMotion ? 10 : 46); i++) {
      const mesh = new THREE.Mesh(this.shardGeo, this.shardMat);
      mesh.position.set(origin.x + (Math.random() - 0.5) * PANEL, origin.y, origin.z + (Math.random() - 0.5) * PANEL);
      mesh.scale.setScalar(0.4 + Math.random() * 1.1);
      this.scene.add(mesh);
      this.particles.push({
        mesh,
        vel: new THREE.Vector3((Math.random() - 0.5) * 5, Math.random() * 4, (Math.random() - 0.5) * 5),
        spin: new THREE.Vector3(Math.random() * 8, Math.random() * 8, Math.random() * 8),
        life: 3.5,
      });
    }
    const a = who ? this.avatars.get(who.toLowerCase()) : this.me;
    a?.fall();
  }

  confetti() {
    sfx.cheer();
    const colors = ["#f59e62", "#7ce3b1", "#a8ecf7", "#ff5d73", "#ffd23f", "#b388ff"];
    const at = new THREE.Vector3(0, 3, FINISH_Z);
    for (let i = 0; i < (this.reduceMotion ? 20 : 120); i++) {
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.18, 0.18, 0.18),
        new THREE.MeshStandardMaterial({ color: colors[i % colors.length], emissive: colors[i % colors.length], emissiveIntensity: 0.3 }),
      );
      mesh.position.copy(at);
      this.scene.add(mesh);
      this.particles.push({
        mesh,
        vel: new THREE.Vector3((Math.random() - 0.5) * 10, 6 + Math.random() * 8, (Math.random() - 0.5) * 10),
        spin: new THREE.Vector3(Math.random() * 6, Math.random() * 6, 0),
        life: 4,
      });
    }
  }

  /** Animate another player's fall when it shows up in the feed. */
  remoteFall(addr: string, row: number, side: number) {
    const a = this.avatars.get(addr.toLowerCase());
    if (a && a.mode !== "fall" && a.mode !== "ghost") {
      a.hoverAt(this.panelPoint(row, side));
      this.shatter(row, side, addr);
      setTimeout(() => {
        a.mode = "idle";
        a.group.visible = false;
      }, 2600);
    }
  }

  // -------------------------------------------------------------- input & camera

  setChoosable(row: number | null, onPick?: (side: number) => void) {
    this.choosableRow = row;
    this.onPick = onPick;
    if (row === null) for (const r of this.panels) for (const p of r) if (p.hovered) ((p.hovered = false), p.refresh());
  }

  setSelected(row: number | null, side: number | null) {
    for (const r of this.panels)
      for (const p of r) {
        const sel = p.row === row && p.side === side;
        if (p.selected !== sel) {
          p.selected = sel;
          p.refresh();
        }
      }
  }

  private hoveredPanel(): GlassPanel | undefined {
    if (this.choosableRow === null) return;
    const row = this.panels[this.choosableRow];
    if (!row) return;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObjects(row.map((p) => p.glass))[0];
    return hit?.object.userData.panel as GlassPanel | undefined;
  }

  private shakeAmt = 0;

  /** A short camera shake: about 0.25 for a hard landing, 0.7 for glass giving way. */
  shake(amount: number) {
    if (!this.reduceMotion) this.shakeAmt = Math.max(this.shakeAmt, amount);
  }

  followMe(on: boolean) {
    this.follow = on ? this.me : undefined;
  }

  // -------------------------------------------------------------- loop

  private tick() {
    const dt = Math.min(this.clock.getDelta(), 0.05);
    const time = this.clock.elapsedTime;

    for (const a of this.avatars.values()) a.update(dt, time);

    // Hover highlight.
    const h = this.hoveredPanel();
    for (const r of this.panels)
      for (const p of r) {
        const hv = p === h;
        if (p.hovered !== hv) {
          p.hovered = hv;
          p.refresh();
        }
      }
    this.renderer.domElement.style.cursor = h ? "pointer" : "default";

    // Particles.
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const q = this.particles[i];
      q.vel.y -= 18 * dt;
      q.mesh.position.addScaledVector(q.vel, dt);
      q.mesh.rotation.x += q.spin.x * dt;
      q.mesh.rotation.y += q.spin.y * dt;
      q.life -= dt;
      if (q.life <= 0) {
        this.scene.remove(q.mesh);
        this.particles.splice(i, 1);
      }
    }

    // Floating rocks.
    const m = new THREE.Matrix4();
    const quat = new THREE.Quaternion();
    this.rockData.forEach((r, i) => {
      const y = r.p.y + (this.reduceMotion ? 0 : Math.sin(time * 0.4 + r.ph) * 0.6);
      quat.setFromEuler(new THREE.Euler(r.ph, r.ph * 2 + time * 0.03, 0));
      m.compose(new THREE.Vector3(r.p.x, y, r.p.z), quat, new THREE.Vector3(r.s, r.s * 0.8, r.s));
      this.rocks.setMatrixAt(i, m);
    });
    this.rocks.instanceMatrix.needsUpdate = true;
    this.gateLight.intensity = 26 + Math.sin(time * 2) * 4;
    if (this.scoutMarker.visible) {
      this.scoutMarker.rotation.y = time * 2;
      this.scoutMarker.position.y = 1.4 + Math.sin(time * 3) * 0.15;
    }

    // Camera.
    if (this.follow) {
      const p = this.follow.group.position;
      const falling = this.follow.mode === "fall";
      const y = Math.max(p.y, falling ? -14 : -1);
      this.camTarget.set(p.x * 0.3, y - 0.5, p.z - 9);
      const desired = new THREE.Vector3(p.x * 0.35 + this.parallax.x * 1.2, y + 7 + this.parallax.y * 0.6, p.z + 10.5);
      if (falling) desired.set(p.x + 2, 4, p.z + 7);
      this.camPos.lerp(desired, 0.06);
    } else {
      this.camTarget.set(0, -1, -13);
      const desired = new THREE.Vector3(13 + this.parallax.x * 2, 9 + this.parallax.y, 12);
      this.camPos.lerp(desired, 0.03);
    }
    this.camLook.lerp(this.camTarget, 0.08);
    this.camera.position.copy(this.camPos);
    this.camera.lookAt(this.camLook);
    if (this.shakeAmt > 0.005) {
      this.camera.position.x += (Math.random() - 0.5) * this.shakeAmt;
      this.camera.position.y += (Math.random() - 0.5) * this.shakeAmt;
      this.shakeAmt *= Math.exp(-dt * 5);
    }
    if (this.follow) for (const a of this.avatars.values()) if (a !== this.me) a.fadeNearCamera(this.camPos);

    this.renderer.render(this.scene, this.camera);
  }
}
