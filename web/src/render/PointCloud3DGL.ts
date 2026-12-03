import type { TelemetryRun } from '../protocol/store';

export interface Camera3D {
  yaw: number;
  pitch: number;
  dist: number;
  chase: boolean;
  /** Pan of the orbit centre, metres to the right of / ahead of the view (middle-button drag). */
  panR?: number;
  panF?: number;
}

const VS_SRC = `#version 300 es
precision highp float;
in vec3 aPos;
in vec3 aCol;
in float aSize;
uniform mat4 uMvp;
out vec3 vCol;
void main() {
  gl_Position = uMvp * vec4(aPos, 1.0);
  gl_PointSize = aSize;
  vCol = aCol;
}`;

const FS_SRC = `#version 300 es
precision mediump float;
in vec3 vCol;
out vec4 outColor;
void main() {
  outColor = vec4(vCol, 1.0);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader error: ${info}`);
  }
  return sh;
}

function mulMat4(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function perspective(fovRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovRad / 2);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = (far + near) * nf;
  m[11] = -1;
  m[14] = 2 * far * near * nf;
  return m;
}

function lookAt(eye: [number, number, number], target: [number, number, number], up: [number, number, number]): Float32Array {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  const zLen = Math.hypot(zx, zy, zz) || 1;
  zx /= zLen;
  zy /= zLen;
  zz /= zLen;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  const xLen = Math.hypot(xx, xy, xz) || 1;
  xx /= xLen;
  xy /= xLen;
  xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float32Array(16);
  m[0] = xx;
  m[1] = yx;
  m[2] = zx;
  m[4] = xy;
  m[5] = yy;
  m[6] = zy;
  m[8] = xz;
  m[9] = yz;
  m[10] = zz;
  m[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  m[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  m[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  m[15] = 1;
  return m;
}

function turboColor(u: number): [number, number, number] {
  const t = Math.max(0, Math.min(1, u));
  const r = Math.max(0, Math.min(1, 0.25 + 1.4 * t - 0.8 * (t - 0.7) * (t - 0.7)));
  const g = Math.max(0, Math.min(1, Math.sin(t * Math.PI) * 0.95 + 0.1));
  const b = Math.max(0, Math.min(1, 1.0 - 1.3 * t + 0.2));
  return [r, g, b];
}

export class PointCloud3DGL {
  private gl: WebGL2RenderingContext | null = null;
  private prog: WebGLProgram | null = null;
  private vboPos: WebGLBuffer | null = null;
  private vboCol: WebGLBuffer | null = null;
  private vboSize: WebGLBuffer | null = null;
  private uMvp: WebGLUniformLocation | null = null;
  private canvasRef: HTMLCanvasElement | null = null;

  private ensureInit(canvas: HTMLCanvasElement): WebGL2RenderingContext | null {
    if (this.canvasRef !== canvas || !this.gl) {
      const gl = canvas.getContext('webgl2', { antialias: true });
      if (!gl) return null;
      const vs = compileShader(gl, gl.VERTEX_SHADER, VS_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_SRC);
      const prog = gl.createProgram()!;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.useProgram(prog);
      this.gl = gl;
      this.prog = prog;
      this.uMvp = gl.getUniformLocation(prog, 'uMvp');
      this.vboPos = gl.createBuffer();
      this.vboCol = gl.createBuffer();
      this.vboSize = gl.createBuffer();
      this.canvasRef = canvas;
    }
    return this.gl;
  }

  dispose(): void {
    if (this.gl) {
      if (this.vboPos) this.gl.deleteBuffer(this.vboPos);
      if (this.vboCol) this.gl.deleteBuffer(this.vboCol);
      if (this.vboSize) this.gl.deleteBuffer(this.vboSize);
      if (this.prog) this.gl.deleteProgram(this.prog);
    }
    this.gl = null;
    this.canvasRef = null;
  }

  draw(canvas: HTMLCanvasElement, run: TelemetryRun, t: number, cam: Camera3D): void {
    const gl = this.ensureInit(canvas);
    if (!gl || !this.prog) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, canvas.clientWidth);
    const h = Math.max(1, canvas.clientHeight);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.enable(gl.DEPTH_TEST);
    gl.clearColor(0.024, 0.036, 0.068, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const primary = run.primaryCarName();
    const ego = run.cars.get(primary)?.carAt(t) ?? null;
    const tz = 0.25;
    const orbitYaw = cam.chase && ego ? ego.yaw + Math.PI + cam.yaw : cam.yaw;
    // The eye sits at orbitYaw from the target: "ahead" is the opposite direction, "right" 90 deg clockwise of it.
    const fx = -Math.cos(orbitYaw), fy = -Math.sin(orbitYaw);
    const tx = (ego ? ego.x : 0) + (cam.panR ?? 0) * fy + (cam.panF ?? 0) * fx;
    const ty = (ego ? ego.y : 0) - (cam.panR ?? 0) * fx + (cam.panF ?? 0) * fy;
    const cosP = Math.cos(cam.pitch);
    const eye: [number, number, number] = [
      tx + Math.cos(orbitYaw) * cosP * cam.dist,
      ty + Math.sin(orbitYaw) * cosP * cam.dist,
      tz + Math.sin(cam.pitch) * cam.dist,
    ];

    const proj = perspective((55 * Math.PI) / 180, w / h, 0.1, 150);
    const view = lookAt(eye, [tx, ty, tz], [0, 0, 1]);
    const mvp = mulMat4(proj, view);

    gl.useProgram(this.prog);
    gl.uniformMatrix4fv(this.uMvp, false, mvp);

    // 1) Draw PointCloud3D points
    if (run.cloud3d && run.cloud3d.x_mm.length > 0) {
      const c = run.cloud3d;
      const n = Math.min(c.x_mm.length, c.y_mm.length, c.z_mm.length);
      const pos = new Float32Array(n * 3);
      const col = new Float32Array(n * 3);
      const sz = new Float32Array(n);
      const unit = (c.scale_mm || 1) / 1000;
      const isLocal = c.frame !== 'map' && ego !== null;
      const cos = isLocal ? Math.cos(ego!.yaw) : 1;
      const sin = isLocal ? Math.sin(ego!.yaw) : 0;
      const ox = isLocal ? ego!.x : 0;
      const oy = isLocal ? ego!.y : 0;

      for (let i = 0; i < n; i++) {
        const lx = c.x_mm[i] * unit;
        const ly = c.y_mm[i] * unit;
        const lz = c.z_mm[i] * unit;
        pos[i * 3] = ox + lx * cos - ly * sin;
        pos[i * 3 + 1] = oy + lx * sin + ly * cos;
        pos[i * 3 + 2] = lz;
        const inten = c.intensity[i] !== undefined ? c.intensity[i] / 255 : Math.min(1, Math.max(0, (lz + 0.1) / 1.4));
        const [r, g, b] = turboColor(inten);
        col[i * 3] = r;
        col[i * 3 + 1] = g;
        col[i * 3 + 2] = b;
        sz[i] = 3.2 * dpr;
      }

      this.drawPrimitive(gl, gl.POINTS, pos, col, sz, n);
    }

    // 2) Draw ground grid + track + car boxes as LINES
    const linePos: number[] = [];
    const lineCol: number[] = [];
    const pushLine = (
      x0: number, y0: number, z0: number,
      x1: number, y1: number, z1: number,
      r: number, g: number, b: number,
    ) => {
      linePos.push(x0, y0, z0, x1, y1, z1);
      lineCol.push(r, g, b, r, g, b);
    };

    const gCenterX = Math.round(tx);
    const gCenterY = Math.round(ty);
    for (let k = -10; k <= 10; k++) {
      pushLine(gCenterX - 10, gCenterY + k, 0, gCenterX + 10, gCenterY + k, 0, 0.14, 0.2, 0.32);
      pushLine(gCenterX + k, gCenterY - 10, 0, gCenterX + k, gCenterY + 10, 0, 0.14, 0.2, 0.32);
    }

    if (run.track) {
      const rl = run.track.raceline;
      for (let i = 0; i + 1 < rl.length; i++) {
        pushLine(rl[i][0], rl[i][1], 0.03, rl[i + 1][0], rl[i + 1][1], 0.03, 0.24, 0.86, 0.59);
      }
      for (const wall of [run.track.left, run.track.right]) {
        for (let i = 0; i + 1 < wall.length; i++) {
          pushLine(wall[i][0], wall[i][1], 0.02, wall[i + 1][0], wall[i + 1][1], 0.02, 0.55, 0.66, 1.0);
        }
      }
    }

    for (const [carId, series] of run.cars.entries()) {
      const car = series.carAt(t);
      if (!car) continue;
      const isEgo = carId === primary;
      const [cr, cg, cb] = isEgo ? [0.24, 0.88, 1.0] : [1.0, 0.71, 0.28];
      const cos = Math.cos(car.yaw);
      const sin = Math.sin(car.yaw);
      const hl = 0.26;
      const hw = 0.14;
      const hz = 0.18;
      const pt = (lx: number, ly: number, lz: number): [number, number, number] => [
        car.x + lx * cos - ly * sin,
        car.y + lx * sin + ly * cos,
        lz,
      ];
      const b = [pt(-hl, -hw, 0), pt(hl, -hw, 0), pt(hl, hw, 0), pt(-hl, hw, 0)];
      const top = [pt(-hl, -hw, hz), pt(hl, -hw, hz), pt(hl, hw, hz), pt(-hl, hw, hz)];
      for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4;
        pushLine(...b[i], ...b[j], cr, cg, cb);
        pushLine(...top[i], ...top[j], cr, cg, cb);
        pushLine(...b[i], ...top[i], cr, cg, cb);
      }
      const st = series.stackAt(t);
      if (st && st.local.length > 1) {
        for (let i = 0; i + 1 < st.local.length; i++) {
          pushLine(st.local[i][0], st.local[i][1], 0.06, st.local[i + 1][0], st.local[i + 1][1], 0.06, 0.24, 0.88, 1.0);
        }
      }
    }

    const lineCount = linePos.length / 3;
    if (lineCount > 0) {
      const sz = new Float32Array(lineCount);
      sz.fill(1.0);
      this.drawPrimitive(gl, gl.LINES, new Float32Array(linePos), new Float32Array(lineCol), sz, lineCount);
    }
  }

  private drawPrimitive(
    gl: WebGL2RenderingContext,
    mode: number,
    pos: Float32Array,
    col: Float32Array,
    size: Float32Array,
    count: number,
  ): void {
    const aPos = gl.getAttribLocation(this.prog!, 'aPos');
    const aCol = gl.getAttribLocation(this.prog!, 'aCol');
    const aSize = gl.getAttribLocation(this.prog!, 'aSize');

    gl.bindBuffer(gl.ARRAY_BUFFER, this.vboPos);
    gl.bufferData(gl.ARRAY_BUFFER, pos, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 3, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.vboCol);
    gl.bufferData(gl.ARRAY_BUFFER, col, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(aCol);
    gl.vertexAttribPointer(aCol, 3, gl.FLOAT, false, 0, 0);

    if (aSize >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.vboSize);
      gl.bufferData(gl.ARRAY_BUFFER, size, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(aSize);
      gl.vertexAttribPointer(aSize, 1, gl.FLOAT, false, 0, 0);
    }

    gl.drawArrays(mode, 0, count);
  }
}
