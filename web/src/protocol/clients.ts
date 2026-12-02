import {
  decodeTelemetryFrame,
  encodeTelemetryClientMsg,
  PROTOCOL_VERSION,
} from './codec';
import type {
  BoardLite,
  BoardSnapshot,
  BoardStateResponse,
  BoardStatic,
  ChannelConfig,
  ClientMsg,
  EstopResponse,
  ImpactResponse,
  MapCatalog,
  Msg,
  RecordingEntry,
  SlotSelectResponse,
  TopicGraphEntry,
  VarsUpdateResponse,
} from './types';

export interface TelemetryCallbacks {
  onStatus: (state: 'connecting' | 'connected' | 'disconnected', info?: string) => void;
  onMessage: (msg: Msg, rawBytes: number) => void;
  onRtt: (rttMs: number) => void;
}

export class TelemetryClient {
  private ws: WebSocket | null = null;
  private closedByUser = false;
  // The last Hello from the car refused this viewer (token, viewer limit).
  private refused = false;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private creditFlushTimer: number | null = null;
  private tokenTimer: number | null = null;
  private bytesAcked = 0;
  private lastCreditSent = 0;
  private cmdSeq = 1;
  private url = '';
  private token = '';
  private pendingChannels: ChannelConfig | null = null;
  private readonly cb: TelemetryCallbacks;

  constructor(cb: TelemetryCallbacks) {
    this.cb = cb;
  }

  connect(url: string, token = '', channels?: ChannelConfig): void {
    this.disconnect();
    this.closedByUser = false;
    this.url = url;
    this.token = token;
    if (channels) this.pendingChannels = channels;
    this.openSocket();
  }

  updateToken(token: string): void {
    if (token === this.token) return;
    this.token = token;
    if (this.tokenTimer !== null) {
      window.clearTimeout(this.tokenTimer);
      this.tokenTimer = null;
    }
    if (!this.url || this.closedByUser) return;
    // ur-telemetry authenticates on the initial ClientMsg::Hello frame, so reconnect once typing settles.
    this.tokenTimer = window.setTimeout(() => {
      this.tokenTimer = null;
      if (!this.closedByUser && this.url) {
        this.connect(this.url, this.token, this.pendingChannels ?? undefined);
      }
    }, 250);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.creditFlushTimer !== null) {
      window.clearTimeout(this.creditFlushTimer);
      this.creditFlushTimer = null;
    }
    if (this.tokenTimer !== null) {
      window.clearTimeout(this.tokenTimer);
      this.tokenTimer = null;
    }
  }

  disconnect(): void {
    this.closedByUser = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.cb.onStatus('disconnected');
  }

  private openSocket(): void {
    if (!this.url || this.closedByUser) return;
    this.cb.onStatus('connecting', this.url);
    const ws = new WebSocket(this.url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.bytesAcked = 0;
    this.lastCreditSent = 0;

    ws.onopen = () => {
      this.cb.onStatus('connected', this.url);
      this.send({
        tag: 'Hello',
        data: { version: PROTOCOL_VERSION, client: 'ur-pit-web', token: this.token },
      });
      this.send({ tag: 'Credit', data: 0 });
      if (this.pendingChannels) {
        this.send({ tag: 'SetChannels', data: this.pendingChannels });
      }
      if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        this.send({ tag: 'Ping', data: { client_t: performance.now() / 1000 } });
      }, 2000);
    };

    ws.onmessage = (ev) => {
      try {
        let byteLen = 0;
        let msg: Msg;
        if (ev.data instanceof ArrayBuffer) {
          byteLen = ev.data.byteLength;
          msg = decodeTelemetryFrame(ev.data);
        } else if (typeof ev.data === 'string') {
          byteLen = ev.data.length;
          msg = decodeTelemetryFrame(ev.data);
        } else {
          return;
        }
        this.bytesAcked += byteLen;
        if (this.bytesAcked - this.lastCreditSent >= 2048) {
          if (this.creditFlushTimer !== null) {
            window.clearTimeout(this.creditFlushTimer);
            this.creditFlushTimer = null;
          }
          this.lastCreditSent = this.bytesAcked;
          this.send({ tag: 'Credit', data: this.bytesAcked });
        } else if (this.creditFlushTimer === null && this.bytesAcked > this.lastCreditSent) {
          this.creditFlushTimer = window.setTimeout(() => {
            this.creditFlushTimer = null;
            if (this.bytesAcked > this.lastCreditSent) {
              this.lastCreditSent = this.bytesAcked;
              this.send({ tag: 'Credit', data: this.bytesAcked });
            }
          }, 50);
        }
        if (msg.tag === 'Hello') {
          this.refused = !msg.data.accepted;
        }
        if (msg.tag === 'Pong') {
          const rtt = Math.max(0, (performance.now() / 1000 - msg.data.client_t) * 1000);
          this.cb.onRtt(rtt);
        }
        this.cb.onMessage(msg, byteLen);
      } catch (err) {
        console.warn('Telemetry decode error:', err);
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect
    };

    ws.onclose = () => {
      if (this.pingTimer !== null) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.creditFlushTimer !== null) {
        window.clearTimeout(this.creditFlushTimer);
        this.creditFlushTimer = null;
      }
      if (!this.closedByUser) {
        this.cb.onStatus('disconnected', 'reconnecting');
        // Refused (token, too many viewers): retry slowly instead of hammering the car.
        this.reconnectTimer = window.setTimeout(() => this.openSocket(), this.refused ? 10000 : 1500);
      } else {
        this.cb.onStatus('disconnected');
      }
    };
  }

  send(msg: ClientMsg): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(encodeTelemetryClientMsg(msg));
    return true;
  }

  setChannels(cfg: ChannelConfig): boolean {
    this.pendingChannels = cfg;
    return this.send({ tag: 'SetChannels', data: cfg });
  }

  sendInitialPose(x: number, y: number, yaw: number): boolean {
    const id = this.cmdSeq++;
    return this.send({
      tag: 'Command',
      data: {
        id,
        cmd: { tag: 'SetInitialPose', x, y, yaw, cov: [0.25, 0.25, 0.07] },
      },
    });
  }

  recordControl(action: 'start' | 'stop' | 'bookmark', label = ''): boolean {
    return this.send({ tag: 'RecordControl', data: { action, label } });
  }
}

async function reqJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const text = await res.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { error: text };
    }
  }
  if (!res.ok) {
    const msg =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? String((parsed as { error: unknown }).error)
        : `HTTP ${res.status}`;
    // The car refused our session (expired, logged out elsewhere, password changed): the app asks
    // for the password again.
    if (res.status === 403 && msg === 'wrong token') window.dispatchEvent(new Event('ur-pit-auth'));
    throw new Error(msg);
  }
  return parsed as T;
}

export class BoardClient {
  private baseUrl: string;

  constructor(baseUrl = '') {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  private u(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  getStatic(): Promise<BoardStatic> {
    return reqJson<BoardStatic>(this.u('/api/static'));
  }

  subscribeLite(
    onLite: (lite: BoardLite) => void,
    onError: (err: boolean) => void,
  ): () => void {
    const es = new EventSource(this.u('/api/lite'));
    es.onmessage = (ev) => {
      onError(false);
      try {
        onLite(JSON.parse(ev.data) as BoardLite);
      } catch (e) {
        console.warn('lite parse error', e);
      }
    };
    es.onerror = () => {
      onError(true);
    };
    return () => es.close();
  }

  async ping(): Promise<number> {
    const t0 = performance.now();
    await reqJson<{ t: number }>(this.u('/api/ping'));
    return performance.now() - t0;
  }

  async probeThroughput(kb = 512): Promise<{ kbps: number; ms: number; bytes: number }> {
    const t0 = performance.now();
    const res = await fetch(this.u(`/api/probe?kb=${kb}`));
    const buf = await res.arrayBuffer();
    const ms = Math.max(1, performance.now() - t0);
    const kbps = (buf.byteLength / 1024 / ms) * 1000;
    return { kbps, ms, bytes: buf.byteLength };
  }

  getState(): Promise<BoardStateResponse> {
    return reqJson<BoardStateResponse>(this.u('/api/state'));
  }

  getVars(): Promise<{ vars: Record<string, string> }> {
    return reqJson<{ vars: Record<string, string> }>(this.u('/api/vars'));
  }

  getSnapshot(): Promise<BoardSnapshot> {
    return reqJson<BoardSnapshot>(this.u('/api/snapshot'));
  }

  getImpact(op: 'stop' | 'start' | 'swap', id: string): Promise<ImpactResponse> {
    const q = new URLSearchParams({ op, id });
    return reqJson<ImpactResponse>(this.u(`/api/impact?${q.toString()}`));
  }

  moduleOp(
    id: string,
    op: 'start' | 'stop' | 'restart',
    token: string,
    opts?: { with_deps?: boolean; cascade?: boolean },
  ): Promise<{ ok: boolean; error?: string }> {
    return reqJson(this.u(`/api/module/${encodeURIComponent(id)}/${op}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        with_deps: opts?.with_deps ?? false,
        cascade: opts?.cascade ?? false,
      }),
    });
  }

  selectSlot(slotId: string, variant: string, token: string): Promise<SlotSelectResponse> {
    return reqJson(this.u(`/api/slot/${encodeURIComponent(slotId)}/select`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, variant }),
    });
  }

  setVars(
    vars: Record<string, string>,
    token: string,
    restartAffected = true,
  ): Promise<VarsUpdateResponse> {
    return reqJson(this.u('/api/vars'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, vars, restart_affected: restartAffected }),
    });
  }

  getMaps(): Promise<MapCatalog> {
    return reqJson<MapCatalog>(this.u('/api/maps'));
  }

  getParams(): Promise<{ params: NonNullable<BoardStatic['tunable_params']> }> {
    return reqJson(this.u('/api/params'));
  }

  setParams(
    updates: { id: string; value: number | boolean | string }[],
    token: string,
  ): Promise<{ ok: boolean; params?: NonNullable<BoardStatic['tunable_params']> }> {
    return reqJson(this.u('/api/params'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, updates }),
    });
  }

  saveParams(token: string): Promise<{ ok: boolean; path?: string }> {
    return reqJson(this.u('/api/params/save'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
  }

  getLog(id: string, n = 200): Promise<{ id: string; lines: string[] }> {
    return reqJson(this.u(`/api/log/${encodeURIComponent(id)}?n=${n}`));
  }

  getTopics(): Promise<{ watch_mode: string; topics: TopicGraphEntry[] }> {
    return reqJson(this.u('/api/topics'));
  }

  probeTopic(topic: string, token: string, durationS = 2.0): Promise<{ ok: boolean; entry?: TopicGraphEntry }> {
    return reqJson(this.u('/api/topics/probe'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, topic, duration_s: durationS }),
    });
  }

  getBridgeChannels(): Promise<{ channels: Partial<ChannelConfig> | null }> {
    return reqJson(this.u('/api/bridge/channels'));
  }

  setBridgeChannels(channels: ChannelConfig, token: string): Promise<{ ok: boolean }> {
    return reqJson(this.u('/api/bridge/channels'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, channels }),
    });
  }

  runAction(id: string, token: string, hold = false): Promise<{ ok: boolean }> {
    return reqJson(this.u(`/api/action/${encodeURIComponent(id)}`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, hold }),
    });
  }

  estop(token: string): Promise<EstopResponse> {
    return reqJson(this.u('/api/estop'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
  }

  listRecordings(): Promise<{ recordings: RecordingEntry[] }> {
    return reqJson(this.u('/api/recordings'));
  }

  recordingUrl(name: string): string {
    return this.u(`/api/recordings/${encodeURIComponent(name)}`);
  }
}
