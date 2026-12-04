export type LinkKind = 'LOCAL' | 'HOTSPOT' | 'LAN';

export interface ServerHello {
  version: number;
  accepted: boolean;
  reason: string;
  car: string;
  commands: string[];
  authenticated: boolean;
  server_t: number;
}

export interface Meta {
  source: string;
  label: string;
  info: string;
}

export interface Sector {
  s0: number;
  s1: number;
  kind: number; // 0 = overtake, 1 = speed
  flag: boolean;
}

export interface Track {
  name: string;
  raceline: [number, number, number, number][]; // [x, y, s, v_ref]
  left: [number, number][];
  right: [number, number][];
  length: number;
  sectors: Sector[];
  boxes: [number, number, number, number, number][]; // [x, y, yaw, len, width]
}

export interface MapImage {
  resolution: number;
  origin: [number, number, number]; // [x, y, yaw]
  width: number;
  height: number;
  rle: [number, number][]; // [val, count]
}

export interface CarState {
  t: number;
  car: string;
  x: number;
  y: number;
  yaw: number;
  vx: number;
  vy: number;
  r: number;
  ax: number;
  ay: number;
  steer: number;
  cmd_steer: number;
  cmd_speed: number;
  target_speed: number;
  s: number;
  d: number;
}

export interface StackState {
  t: number;
  car: string;
  state: string;
  local: [number, number, number][]; // [x, y, v]
  avoid: [number, number][];
  recovery: [number, number][];
  pred: [number, number][];
  ego_pred: [number, number][];
}

export interface Obstacles {
  t: number;
  car: string;
  dets: [number, number, number, number][]; // [x, y, size, is_static]
}

export interface Scan {
  t: number;
  car: string;
  angle_min: number;
  angle_inc: number;
  ranges_mm: number[];
}

export interface RaceEvent {
  t: number;
  car: string;
  kind: string;
  text: string;
  value: number | null;
}

export interface CommandAck {
  t: number;
  id: number;
  ok: boolean;
  message: string;
}

export interface Pong {
  client_t: number;
  server_t: number;
}

export interface LinkStats {
  t: number;
  sent: number;
  dropped: number;
  bytes_per_s: number;
  clients: number;
}

export interface Metrics {
  t: number;
  car: string;
  values: [string, number][];
}

export type OverlayKind =
  | { kind: 'Polyline'; points: [number, number][] }
  | { kind: 'Points'; points: [number, number, number][] }
  | { kind: 'Circles'; circles: [number, number, number][] }
  | { kind: 'Text'; x: number; y: number; text: string };

export interface OverlayItem {
  layer: string;
  frame: string;
  color: [number, number, number, number];
  width: number;
  kind: OverlayKind;
}

export interface OverlayFrame {
  t: number;
  car: string;
  items: OverlayItem[];
}

export interface Cloud3D {
  t: number;
  car: string;
  frame: string;
  scale_mm: number;
  x_mm: Int16Array;
  y_mm: Int16Array;
  z_mm: Int16Array;
  intensity: Uint8Array;
}

export interface TfLink {
  parent: string;
  child: string;
  tx: [number, number, number];
  rpy: [number, number, number];
  age_ms: number;
  stamp_skew_ms: number;
}

export interface TfHealth {
  t: number;
  links: TfLink[];
}

export type Msg =
  | { tag: 'Hello'; data: ServerHello }
  | { tag: 'Meta'; data: Meta }
  | { tag: 'Track'; data: Track }
  | { tag: 'Map'; data: MapImage }
  | { tag: 'Car'; data: CarState }
  | { tag: 'Stack'; data: StackState }
  | { tag: 'Obstacles'; data: Obstacles }
  | { tag: 'Scan'; data: Scan }
  | { tag: 'Event'; data: RaceEvent }
  | { tag: 'Ack'; data: CommandAck }
  | { tag: 'Pong'; data: Pong }
  | { tag: 'Stats'; data: LinkStats }
  | { tag: 'Metrics'; data: Metrics }
  | { tag: 'Overlay'; data: OverlayFrame }
  | { tag: 'PointCloud3D'; data: Cloud3D }
  | { tag: 'TfHealth'; data: TfHealth };

export interface RateChannel {
  enabled: boolean;
  max_hz: number;
}

export interface ScanChannel extends RateChannel {
  max_beams: number;
}

export interface Cloud3DChannel extends RateChannel {
  max_points: number;
  voxel_m: number;
}

export interface ChannelConfig {
  core: RateChannel;
  scan: ScanChannel;
  pointcloud3d: Cloud3DChannel;
  overlays: RateChannel;
  metrics: RateChannel;
  tf: RateChannel;
  map: { enabled: boolean };
}

export interface ClientHello {
  version: number;
  client: string;
  token: string;
}

export type Command = {
  tag: 'SetInitialPose';
  x: number;
  y: number;
  yaw: number;
  cov: [number, number, number];
};

export type ClientMsg =
  | { tag: 'Hello'; data: ClientHello }
  | { tag: 'Ping'; data: { client_t: number } }
  | { tag: 'Command'; data: { id: number; cmd: Command } }
  | { tag: 'Credit'; data: number }
  | { tag: 'SetChannels'; data: ChannelConfig }
  | { tag: 'RecordControl'; data: { action: 'start' | 'stop' | 'bookmark'; label: string } };

// ---- Control Board HTTP/SSE Types ----

export type ModuleHealth =
  | 'running'
  | 'starting'
  | 'degraded'
  | 'blocked'
  | 'failed'
  | 'stopping'
  | 'stopped'
  | 'external'
  | 'offline'
  | string;

export interface LayerSpec {
  id: string;
  name: string;
  aside?: boolean;
}

export interface TopicSpec {
  topic: string;
  type: string;
  hz: number;
  latched?: boolean;
  /** Heavy types (point clouds, images) are measured only with `measure: true` in the manifest. */
  measure?: boolean;
}

const HEAVY_TYPES = ['sensor_msgs/msg/Image', 'sensor_msgs/msg/CompressedImage', 'sensor_msgs/msg/PointCloud2'];

/** The board does not subscribe to this topic, so its rate is unknown (not 0). */
export function unmeasured(t: TopicSpec): boolean {
  return !t.measure && HEAVY_TYPES.includes(t.type);
}

export interface ModuleSpec {
  id: string;
  name: string;
  layer: string;
  description?: string;
  nodes?: string[];
  managed: boolean;
  drives_car: boolean;
  provides: TopicSpec[];
  requires: string[];
  slot?: string;
  variant?: string;
}

export interface SlotVariantSpec {
  id: string;
  name: string;
  description?: string;
  grace_s?: number;
  provides?: TopicSpec[];
  requires?: string[];
}

export interface SlotSpec {
  id: string;
  name: string;
  layer: string;
  active: string;
  variants: SlotVariantSpec[];
}

export interface EdgeSpec {
  from: string;
  to: string;
  topic: string;
  live?: boolean;
  hz?: number;
}

export interface ActionSpec {
  id: string;
  name: string;
  description?: string;
  tier?: 'observe' | 'operate' | 'actuate';
  require_stopped?: boolean;
  deadman_ms?: number;
  bypass_confirm?: boolean;
}

export interface TunableParam {
  id: string;
  node: string;
  param: string;
  label?: string;
  type: 'float' | 'int' | 'bool' | 'string';
  min?: number | null;
  max?: number | null;
  step?: number | null;
  default?: number | boolean | string;
  value?: number | boolean | string;
  allow_while_moving?: boolean;
  unit?: string;
}

export interface BoardStatic {
  board: string;
  map_tools?: MapTool[];
  mode?: 'sim' | 'real' | string;
  host?: string;
  motion_topic?: string | null;
  layers: LayerSpec[];
  modules: ModuleSpec[];
  slots?: SlotSpec[];
  edges: EdgeSpec[];
  actions: ActionSpec[];
  tunable_params?: TunableParam[];
  vars?: Record<string, string>;
  ws_port?: number;
  watch_mode?: string;
  link_kind?: LinkKind;
  commands: boolean;
  token_required: boolean;
  /** The car has a password: log in with it (POST /api/login) instead of a shared token. */
  password_login?: boolean;
  /** Port of the car's HTTPS front end, if it has one; its CA is at /ca.crt when `ca_cert`. */
  https_port?: number | null;
  ca_cert?: boolean;
  /** The board offers a shell at /api/term (over HTTPS, after login). */
  terminal?: boolean;
  bridge_channels?: Partial<ChannelConfig> | null;
}

export interface LiteModule {
  id: string;
  h: ModuleHealth;
  pr: number[];
  rq: number[];
  p?: string;
  ad?: number;
  tx?: string;
}

export interface BoardLite {
  m: LiteModule[];
  mo: {
    ok: boolean;
    fl: boolean;
    br: string[];
    hold: boolean;
  };
  ev: number;
  last?: string | null;
  slots?: Record<string, string>;
  active_slots?: Record<string, string>;
  vars?: Record<string, string>;
  /** The board sends the current recording file name, or null when not recording. */
  rec?: string | null;
  link_kind?: LinkKind;
  bridge_bps?: number;
  /** Car vitals (manifest `vitals:`): battery voltage and free disk. lvl: ok | warn | low | none. */
  vit?: {
    bat?: { v: number | null; lvl: 'ok' | 'warn' | 'low' | 'none' };
    disk?: { free_gb: number; total_gb: number; lvl: 'ok' | 'warn' };
  };
  /** Race lock: the board refuses every command except E-STOP and unlock. */
  locked?: boolean;
  /** Tuning lock: parameters cannot change. */
  tune_locked?: boolean;
}

export interface BoardEvent {
  t: number;
  level: string;
  text: string;
}

export interface EstopResponse {
  ok: boolean;
  stopped?: string[];
  zeros_sent?: number;
  errors?: string[];
}

export interface SlotSelectResponse {
  ok: boolean;
  changed?: boolean;
  restarted?: boolean;
}

export interface VarsUpdateResponse {
  ok: boolean;
  vars?: Record<string, string>;
  affected?: string[];
  restarted?: string[];
}

export interface BoardStateTopic {
  name: string;
  type: string;
  hz: number;
  bps: number;
  msg_bytes: number;
  age_s: number | null;
  selected?: boolean;
  provider?: string | null;
}

export interface BoardStateResponse {
  topics?: BoardStateTopic[];
  vars?: Record<string, string>;
}

export interface ImpactResponse {
  op: string;
  id: string;
  name: string;
  affected?: { id: string; name: string; topics: string[] }[];
  stops_car?: boolean;
  motion_topic?: string | null;
  cascade?: string[];
  missing?: { topic: string; provider?: string; provider_name?: string }[];
  chain?: { id: string; name: string }[];
}

export interface TopicGraphEntry {
  name: string;
  type: string;
  in_manifest: boolean;
  subscribed: boolean;
  hz: number;
  bps: number;
  msg_bytes: number;
  age_s: number | null;
  probing?: boolean;
}

export interface MapCatalog {
  maps_dir: string;
  maps: {
    name: string;
    racelines: string[];
    ot_sectors: string[];
    /** Has a SLAM map to localize on / a raceline and sectors to drive. */
    localize?: boolean;
    drive?: boolean;
  }[];
  vars: Record<string, string>;
}

/** Manifest `map_tools`: a command run on the car with checked inputs. */
export interface MapTool {
  id: string;
  name: string;
  description?: string;
  inputs: { id: string; label?: string; kind: 'name' | 'map' | 'float'; default?: number | string | null; min?: number; max?: number }[];
}

export interface RecordingEntry {
  name: string;
  size_bytes: number;
  mtime_s: number;
  duration_s?: number;
  label?: string;
}

export type BoardSnapshot = Record<string, unknown>;
