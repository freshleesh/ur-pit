import { useEffect, useState } from 'react';
import type { BoardClient } from '../protocol/clients';
import type { BoardStatic, ChannelConfig, LinkStats, TopicGraphEntry } from '../protocol/types';

interface BridgeViewProps {
  board: BoardClient;
  staticInfo: BoardStatic | null;
  channels: ChannelConfig;
  stats: LinkStats | null;
  rxBytesPerS: number;
  rttMs: number | null;
  token: string;
  onUpdateChannels: (next: ChannelConfig) => void;
  onToast: (msg: string) => void;
}

export function BridgeView({
  board,
  staticInfo,
  channels,
  stats,
  rxBytesPerS,
  rttMs,
  token,
  onUpdateChannels,
  onToast,
}: BridgeViewProps) {
  const [topics, setTopics] = useState<TopicGraphEntry[]>([]);
  const [watchMode, setWatchMode] = useState(staticInfo?.watch_mode || 'manifest');
  const [filter, setFilter] = useState('');
  const [probingTopic, setProbingTopic] = useState<string | null>(null);
  const [probeBw, setProbeBw] = useState<{ kbps: number; ms: number } | null>(null);

  const loadTopics = async () => {
    try {
      const res = await board.getTopics();
      setTopics(res.topics);
      setWatchMode(res.watch_mode);
      return;
    } catch {
      // Fallback to /api/state when /api/topics is not yet exposed by ur-control-board
    }
    try {
      const st = await board.getState();
      setWatchMode(staticInfo?.watch_mode || 'manifest');
      if (st.topics) {
        setTopics(
          st.topics.map((t) => ({
            name: t.name,
            type: t.type,
            in_manifest: Boolean(t.provider),
            subscribed: true,
            hz: t.hz,
            bps: t.bps,
            msg_bytes: t.msg_bytes,
            age_s: t.age_s,
          })),
        );
      }
    } catch {
      // ignore if board offline
    }
  };

  useEffect(() => {
    void loadTopics();
  }, [board]);

  const probeTopic = async (topicName: string) => {
    setProbingTopic(topicName);
    try {
      const res = await board.probeTopic(topicName, token, 2.0);
      if (res.entry) {
        setTopics((prev) => prev.map((t) => (t.name === topicName ? res.entry! : t)));
        onToast(`Probed ${topicName}: ${res.entry.hz.toFixed(1)} Hz`);
      }
    } catch (err) {
      onToast(`Probe failed: ${(err as Error).message}`);
    } finally {
      setProbingTopic(null);
    }
  };

  const runBwProbe = async () => {
    try {
      const r = await board.probeThroughput(512);
      setProbeBw({ kbps: r.kbps, ms: r.ms });
      onToast(`Link throughput: ${(r.kbps / 1024).toFixed(2)} MB/s (${r.ms.toFixed(0)} ms)`);
    } catch (err) {
      onToast(`Probe failed: ${(err as Error).message}`);
    }
  };

  const filteredTopics = topics.filter(
    (t) =>
      t.name.toLowerCase().includes(filter.toLowerCase()) ||
      t.type.toLowerCase().includes(filter.toLowerCase()),
  );

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.15fr', gap: 12 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="panel">
          <div className="panel-head">
            <span>Dynamic Telemetry Channels — ur-pit-bridge</span>
            <span className="tag ok">OFF = 0 ROS Subs</span>
          </div>

          <table className="tbl">
            <thead>
              <tr>
                <th>Channel</th>
                <th>Sub State</th>
                <th>Budget / Rate</th>
              </tr>
            </thead>
            <tbody className="mono">
              <tr>
                <td>core (odom + cmd + stack)</td>
                <td>
                  <button
                    className={`chip ${channels.core.enabled ? 'on' : ''}`}
                    onClick={() =>
                      onUpdateChannels({
                        ...channels,
                        core: { ...channels.core, enabled: !channels.core.enabled },
                      })
                    }
                  >
                    {channels.core.enabled ? 'ON' : 'OFF'}
                  </button>
                </td>
                <td>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 68 }}
                    value={channels.core.max_hz}
                    min={1}
                    max={100}
                    onChange={(e) =>
                      onUpdateChannels({
                        ...channels,
                        core: { ...channels.core, max_hz: Number(e.target.value) || 50 },
                      })
                    }
                  />{' '}
                  Hz
                </td>
              </tr>

              <tr>
                <td>scan (2D LaserScan)</td>
                <td>
                  <button
                    className={`chip ${channels.scan.enabled ? 'on' : ''}`}
                    onClick={() =>
                      onUpdateChannels({
                        ...channels,
                        scan: { ...channels.scan, enabled: !channels.scan.enabled },
                      })
                    }
                  >
                    {channels.scan.enabled ? 'ON' : 'OFF'}
                  </button>
                </td>
                <td style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 58 }}
                    value={channels.scan.max_hz}
                    min={1}
                    max={40}
                    onChange={(e) =>
                      onUpdateChannels({
                        ...channels,
                        scan: { ...channels.scan, max_hz: Number(e.target.value) || 10 },
                      })
                    }
                  />
                  Hz
                  <input
                    type="number"
                    className="input"
                    style={{ width: 64 }}
                    value={channels.scan.max_beams}
                    min={60}
                    max={1080}
                    step={60}
                    onChange={(e) =>
                      onUpdateChannels({
                        ...channels,
                        scan: { ...channels.scan, max_beams: Number(e.target.value) || 360 },
                      })
                    }
                  />
                  beams
                </td>
              </tr>

              <tr>
                <td>pointcloud3d (voxel i16 mm)</td>
                <td>
                  <button
                    className={`chip ${channels.pointcloud3d.enabled ? 'on' : ''}`}
                    onClick={() =>
                      onUpdateChannels({
                        ...channels,
                        pointcloud3d: {
                          ...channels.pointcloud3d,
                          enabled: !channels.pointcloud3d.enabled,
                        },
                      })
                    }
                  >
                    {channels.pointcloud3d.enabled ? 'ON' : 'OFF'}
                  </button>
                </td>
                <td style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input
                    type="number"
                    className="input"
                    style={{ width: 52 }}
                    value={channels.pointcloud3d.max_hz}
                    min={1}
                    max={15}
                    onChange={(e) =>
                      onUpdateChannels({
                        ...channels,
                        pointcloud3d: {
                          ...channels.pointcloud3d,
                          max_hz: Number(e.target.value) || 5,
                        },
                      })
                    }
                  />
                  Hz
                  <input
                    type="number"
                    className="input"
                    style={{ width: 68 }}
                    value={channels.pointcloud3d.max_points}
                    min={500}
                    max={12000}
                    step={500}
                    onChange={(e) =>
                      onUpdateChannels({
                        ...channels,
                        pointcloud3d: {
                          ...channels.pointcloud3d,
                          max_points: Number(e.target.value) || 4000,
                        },
                      })
                    }
                  />
                  pts
                </td>
              </tr>

              <tr>
                <td>overlays (Path + MarkerArray)</td>
                <td>
                  <button
                    className={`chip ${channels.overlays.enabled ? 'on' : ''}`}
                    onClick={() =>
                      onUpdateChannels({
                        ...channels,
                        overlays: { ...channels.overlays, enabled: !channels.overlays.enabled },
                      })
                    }
                  >
                    {channels.overlays.enabled ? 'ON' : 'OFF'}
                  </button>
                </td>
                <td>{channels.overlays.max_hz} Hz</td>
              </tr>

              <tr>
                <td>metrics (/ur_pit/metrics)</td>
                <td>
                  <button
                    className={`chip ${channels.metrics.enabled ? 'on' : ''}`}
                    onClick={() =>
                      onUpdateChannels({
                        ...channels,
                        metrics: { ...channels.metrics, enabled: !channels.metrics.enabled },
                      })
                    }
                  >
                    {channels.metrics.enabled ? 'ON' : 'OFF'}
                  </button>
                </td>
                <td>{channels.metrics.max_hz} Hz</td>
              </tr>

              <tr>
                <td>tf (/tf health & skew)</td>
                <td>
                  <button
                    className={`chip ${channels.tf.enabled ? 'on' : ''}`}
                    onClick={() =>
                      onUpdateChannels({
                        ...channels,
                        tf: { ...channels.tf, enabled: !channels.tf.enabled },
                      })
                    }
                  >
                    {channels.tf.enabled ? 'ON' : 'OFF'}
                  </button>
                </td>
                <td>{channels.tf.max_hz} Hz</td>
              </tr>

              <tr>
                <td>map (/map OccupancyGrid)</td>
                <td>
                  <button
                    className={`chip ${channels.map.enabled ? 'on' : ''}`}
                    onClick={() =>
                      onUpdateChannels({
                        ...channels,
                        map: { enabled: !channels.map.enabled },
                      })
                    }
                  >
                    {channels.map.enabled ? 'ON' : 'OFF'}
                  </button>
                </td>
                <td>latched</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div className="panel">
          <div className="panel-head">
            <span>Link Flow Control & WiFi Probe</span>
            <button className="btn primary" onClick={() => void runBwProbe()}>
              Probe 512 KB
            </button>
          </div>
          <div className="kpi-grid">
            <div className="kpi">
              <div className="kpi-lbl">WS RX Rate</div>
              <div className="kpi-val mono">{(rxBytesPerS / 1024).toFixed(1)} kB/s</div>
            </div>
            <div className="kpi">
              <div className="kpi-lbl">WS Ping RTT</div>
              <div className="kpi-val mono">{rttMs !== null ? `${rttMs.toFixed(1)} ms` : '--'}</div>
            </div>
            <div className="kpi">
              <div className="kpi-lbl">Sent / Dropped</div>
              <div className="kpi-val mono">
                {stats ? `${stats.sent} / ${stats.dropped}` : '--'}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-lbl">HTTP Probe</div>
              <div className="kpi-val mono">
                {probeBw ? `${(probeBw.kbps / 1024).toFixed(1)} MB/s` : '--'}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-head">
          <span>Passive ROS Graph — watch_mode={watchMode}</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="search"
              className="input mono"
              placeholder="search topic..."
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <button className="btn" onClick={() => void loadTopics()}>
              Refresh
            </button>
          </div>
        </div>
        <table className="tbl mono">
          <thead>
            <tr>
              <th>Topic</th>
              <th>Type</th>
              <th>Watch</th>
              <th>Rate</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {filteredTopics.map((tp) => (
              <tr key={tp.name}>
                <td>{tp.name}</td>
                <td style={{ color: 'var(--dim)', fontSize: 11 }}>{tp.type}</td>
                <td>
                  <span className={`tag ${tp.subscribed ? 'ok' : ''}`}>
                    {tp.in_manifest ? 'manifest' : tp.subscribed ? 'active' : 'passive'}
                  </span>
                </td>
                <td>
                  {tp.hz > 0 ? `${tp.hz.toFixed(1)} Hz · ${(tp.bps / 1024).toFixed(1)} kB/s` : '--'}
                </td>
                <td>
                  <button
                    className="btn"
                    style={{ padding: '3px 8px', fontSize: 11 }}
                    disabled={probingTopic === tp.name}
                    onClick={() => void probeTopic(tp.name)}
                  >
                    {probingTopic === tp.name ? 'Probing...' : 'Probe 2s'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
