import { StateMachineMonitor } from '../components/StateMachineMonitor';
import { PpcControls } from '../components/PpcControls';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { BoardClient } from '../protocol/clients';
import { unmeasured } from '../protocol/types';
import type {
  BoardLite,
  BoardSnapshot,
  BoardStatic,
  ImpactResponse,
  ModuleSpec,
} from '../protocol/types';

interface ControlBoardViewProps {
  board: BoardClient;
  staticInfo: BoardStatic | null;
  lite: BoardLite | null;
  token: string;
  onRefreshStatic: () => void;
  onToast: (msg: string) => void;
}

function dotClass(h: string): string {
  if (h === 'running') return 'ok';
  if (h === 'external') return 'ext';
  if (h === 'starting' || h === 'degraded' || h === 'blocked' || h === 'stopping') return 'warn';
  return 'bad';
}

export function ControlBoardView({ board, staticInfo, lite, token, onRefreshStatic, onToast }: ControlBoardViewProps) {
  const [showStateMachine, setShowStateMachine] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const dagColsRef = useRef<HTMLDivElement | null>(null);
  const [edgePaths, setEdgePaths] = useState<
    { key: string; from: string; to: string; topic: string; d: string; x1: number; y1: number; x2: number; y2: number; live: boolean }[]
  >([]);
  const [impactModal, setImpactModal] = useState<{
    action: 'start' | 'stop' | 'restart' | 'slot';
    id: string;
    variant?: string;
    impact: ImpactResponse;
  } | null>(null);
  const [snapshotJson, setSnapshotJson] = useState<BoardSnapshot | null>(null);

  // On-demand log polling strictly ONLY while inline drawer is open
  useEffect(() => {
    if (!selectedId) {
      setLogLines([]);
      return;
    }
    let alive = true;
    const pull = async () => {
      try {
        const res = await board.getLog(selectedId, 160);
        if (alive) setLogLines(res.lines);
      } catch {
        // ignore transient offline errors
      }
    };
    void pull();
    const timer = window.setInterval(() => void pull(), 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [selectedId, board]);

  const recomputeEdges = useCallback(() => {
    const container = dagColsRef.current;
    if (!container || !staticInfo) {
      setEdgePaths([]);
      return;
    }
    const cRect = container.getBoundingClientRect();
    const rects = new Map<string, { left: number; right: number; midY: number }>();
    container.querySelectorAll<HTMLElement>('[data-mod-id]').forEach((el) => {
      const id = el.dataset.modId;
      if (!id) return;
      const r = el.getBoundingClientRect();
      rects.set(id, {
        left: r.left - cRect.left,
        right: r.right - cRect.left,
        midY: (r.top + r.bottom) / 2 - cRect.top,
      });
    });

    const liteMap = new Map(lite?.m.map((m) => [m.id, m]) ?? []);
    const modMap = new Map(staticInfo.modules.map((m) => [m.id, m]));
    const next: {
      key: string;
      from: string;
      to: string;
      topic: string;
      d: string;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      live: boolean;
    }[] = [];

    for (const edge of staticInfo.edges) {
      const a = rects.get(edge.from);
      const b = rects.get(edge.to);
      if (!a || !b) continue;
      const forward = b.left >= a.right - 2;
      const x1 = forward ? a.right : a.left;
      const y1 = a.midY;
      const x2 = forward ? b.left : b.right;
      const y2 = b.midY;
      const dx = Math.max(26, Math.abs(x2 - x1) * 0.45);
      const cx1 = forward ? x1 + dx : x1 - dx;
      const cx2 = forward ? x2 - dx : x2 + dx;
      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${y1.toFixed(1)}, ${cx2.toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;

      const srcMod = modMap.get(edge.from);
      const srcLite = liteMap.get(edge.from);
      const provIdx = srcMod ? srcMod.provides.findIndex((p) => p.topic === edge.topic) : -1;
      const topicHz = provIdx >= 0 && srcLite ? srcLite.pr[provIdx] ?? 0 : 0;
      const live = topicHz > 0 || srcLite?.h === 'running' || srcLite?.h === 'external';

      next.push({
        key: `${edge.from}->${edge.to}:${edge.topic}`,
        from: edge.from,
        to: edge.to,
        topic: edge.topic,
        d,
        x1,
        y1,
        x2,
        y2,
        live,
      });
    }
    setEdgePaths(next);
  }, [staticInfo, lite]);

  useEffect(() => {
    recomputeEdges();
    const container = dagColsRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => recomputeEdges());
    ro.observe(container);
    return () => ro.disconnect();
  }, [recomputeEdges]);

  if (!staticInfo) {
    return (
      <div className="panel">
        <div className="panel-head">Control Board Offline</div>
        <p style={{ color: 'var(--dim)' }}>
          No `ur-pit-board` HTTP API detected on this origin. Start `ur-pit-board` or `npm run mock` to control modules.
        </p>
      </div>
    );
  }

  const liteById = new Map(lite?.m.map((m) => [m.id, m]) ?? []);
  const slotById = new Map(staticInfo.slots?.map((s) => [s.id, s]) ?? []);
  const mainLayers = staticInfo.layers.filter((l) => !l.aside);
  const asideLayers = staticInfo.layers.filter((l) => l.aside);
  const orderedLayers = [...mainLayers, ...asideLayers];
  const selectedMod: ModuleSpec | undefined = staticInfo.modules.find((m) => m.id === selectedId);

  const requestModuleOp = async (id: string, op: 'start' | 'stop' | 'restart') => {
    if (op === 'stop') {
      try {
        const impact = await board.getImpact('stop', id);
        if ((impact.affected && impact.affected.length > 0) || impact.stops_car) {
          setImpactModal({ action: op, id, impact });
          return;
        }
      } catch {
        // proceed directly if impact endpoint unavailable
      }
    }
    try {
      await board.moduleOp(id, op, token);
      onToast(`${id}: ${op} sent`);
    } catch (err) {
      onToast(`Error: ${(err as Error).message}`);
    }
  };

  const requestSlotSwap = async (slotId: string, variantId: string) => {
    try {
      await board.selectSlot(slotId, variantId, token);
      onRefreshStatic();
      onToast(`Slot ${slotId} switched to ${variantId}`);
    } catch (err) {
      onToast(`Slot swap failed: ${(err as Error).message}`);
    }
  };

  const confirmImpactOp = async (cascadeOrDeps: boolean) => {
    if (!impactModal) return;
    const { action, id } = impactModal;
    setImpactModal(null);
    try {
      if (action === 'start' || action === 'stop' || action === 'restart') {
        await board.moduleOp(id, action, token, {
          cascade: action === 'stop' ? cascadeOrDeps : false,
          with_deps: action === 'start' ? cascadeOrDeps : false,
        });
        onToast(`${id}: ${action} executed`);
      }
    } catch (err) {
      onToast(`Error: ${(err as Error).message}`);
    }
  };

  const triggerSnapshot = async () => {
    try {
      const snap = await board.getSnapshot();
      setSnapshotJson(snap);
    } catch (err) {
      onToast(`Snapshot failed: ${(err as Error).message}`);
    }
  };

  return (
    <div className="board-layout">
      {showStateMachine && <StateMachineMonitor token={token} onClose={() => setShowStateMachine(false)} />}
      <div className="panel" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <button
          className="btn"
          title="Read ur-pit.yaml again; running modules keep running"
          onClick={async () => {
            const r = await fetch('/api/reload', { method: 'POST', body: JSON.stringify({ token }) });
            const j = await r.json();
            if (j.ok) {
              const x = j.reload;
              onToast(`Config reloaded: ${x.added.length} added, ${x.removed.length} removed, ${x.changed.length} changed`);
              onRefreshStatic();
            } else onToast(`Reload refused: ${j.error}`);
          }}
        >
          Reload config
        </button>
        <span style={{ fontWeight: 800, color: 'var(--brand)', letterSpacing: 0.7 }}>ACTIONS</span>
        {staticInfo.tunable_params?.some(p => p.id === 'ppc_enabled') &&
          <PpcControls board={board} token={token} disabled={!staticInfo.commands || !!lite?.locked || !!lite?.tune_locked}
            onRefresh={onRefreshStatic} onToast={onToast} />}
        <button className="btn" onClick={() => setShowStateMachine(v => !v)}>STATE MACHINE 보기</button>
        {staticInfo.actions
          .filter((a) => !a.bypass_confirm)
          .map((act) =>
            (act.deadman_ms ?? 0) > 0 ? (
              <HoldButton key={act.id} name={act.name} title={act.description} deadmanMs={act.deadman_ms ?? 0}
                send={(hold) => board.runAction(act.id, token, hold)} onError={(e) => onToast(`Action refused: ${e}`)} />
            ) : (
            <button
              key={act.id}
              className="btn"
              onClick={async () => {
                try {
                  await board.runAction(act.id, token);
                  onToast(`Action triggered: ${act.name}`);
                } catch (err) {
                  onToast(`Action refused: ${(err as Error).message}`);
                }
              }}
              title={act.description}
            >
              {act.name}
            </button>
          ))}
        <div className="spacer" />
        <button className="btn primary" onClick={() => void triggerSnapshot()}>
          AI Snapshot (/api/snapshot)
        </button>
      </div>

      <div className="dag-scroll">
        <div className="dag-columns" ref={dagColsRef}>
          {/* Edges in two layers (2026-12-04, nuc14): normally behind the blocks (a line never covers a block); the
              lines of the hovered or selected block are drawn again above the blocks. */}
          {(['under', 'over'] as const).map((layerName) => (
            <svg key={layerName} className={`dag-edges ${layerName}`} aria-hidden="true">
              {edgePaths.map((ep) => {
                const focus = hoveredId ?? selectedId;
                const hi = focus ? ep.from === focus || ep.to === focus : false;
                if ((layerName === 'over') !== hi) return null;
                const stroke = ep.live
                  ? hi
                    ? '#3ee0ff'
                    : 'rgba(61, 220, 151, 0.52)'
                  : 'rgba(255, 93, 108, 0.45)';
                return (
                  <g key={ep.key}>
                    <path
                      d={ep.d}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={hi ? 2.4 : 1.5}
                      strokeDasharray={ep.live ? undefined : '5 4'}
                    />
                    <circle cx={ep.x1} cy={ep.y1} r={hi ? 3.5 : 2.5} fill={stroke} />
                    <circle cx={ep.x2} cy={ep.y2} r={hi ? 3.5 : 2.5} fill={stroke} />
                  </g>
                );
              })}
            </svg>
          ))}
          {orderedLayers.map((layer) => {
            const mods = staticInfo.modules.filter((m) => m.layer === layer.id);
            return (
              <div key={layer.id} className={`dag-col ${layer.aside ? 'aside' : ''}`}>
                <div className="dag-col-title">{layer.name}</div>
                {mods.flatMap((m) => {
                  // A slot is drawn as one block per variant (2026-12-04, nuc14): the stock block and the team's own
                  // block side by side. Only the active variant runs; Start on another block switches the slot to it
                  // (the board stops the running variant first), so two providers of one topic never run together.
                  const slot = slotById.get(m.slot || m.id);
                  const activeVar = slot ? (lite?.slots?.[slot.id] ?? lite?.active_slots?.[slot.id] ?? slot.active) : undefined;
                  const variants: ({ id: string; name: string; description?: string } | undefined)[] = slot ? slot.variants : [undefined];
                  return variants.map((v) => {
                  const isActive = !v || v.id === activeVar;
                  const lm = isActive ? liteById.get(m.id) : undefined;
                  const health = isActive ? lm?.h || 'stopped' : 'stopped';
                  const cardKey = v ? `${m.id}:${v.id}` : m.id;
                  const startCard = async () => {
                    if (v && slot && !isActive) {
                      await requestSlotSwap(slot.id, v.id);
                      // a running slot is restarted on the new variant by the board; a stopped one is started here
                      if ((liteById.get(m.id)?.h || 'stopped') === 'stopped') void requestModuleOp(m.id, 'start');
                    } else {
                      void requestModuleOp(m.id, 'start');
                    }
                  };

                  return (
                    <div
                      key={cardKey}
                      data-mod-id={isActive ? m.id : cardKey}
                      className={`mod-card h-${health} ${selectedId === m.id && isActive ? 'sel' : ''} ${isActive ? '' : 'standby'}`}
                      onMouseEnter={() => setHoveredId(m.id)}
                      onMouseLeave={() => setHoveredId((prev) => (prev === m.id ? null : prev))}
                      onClick={() => isActive && setSelectedId((prev) => (prev === m.id ? null : m.id))}
                      title={v?.description || m.description}
                    >
                      <div className="mod-head">
                        <span className={`dot ${dotClass(health)}`} />
                        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {v ? v.name : m.name}
                        </span>
                        {m.drives_car && isActive && <span className="tag ok">CAR</span>}
                      </div>

                      <div className="mod-sub mono">
                        <span>{v && !isActive ? `standby · ${slot?.name ?? ''}` : health}</span>
                        <span>
                          {isActive
                            ? m.provides
                                .map((p, idx) => (unmeasured(p) ? `—/${p.hz || 1}Hz` : `${lm?.pr[idx] ?? 0}/${p.hz || 1}Hz`))
                                .join(' ')
                            : ''}
                        </span>
                      </div>

                      {m.managed && (
                        <div
                          style={{ display: 'flex', gap: 4, marginTop: 8 }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            className="btn"
                            style={{ flex: 1, padding: '3px 6px', fontSize: 11 }}
                            onClick={() => void startCard()}
                            title={v && !isActive ? `switch ${slot?.name ?? 'slot'} to ${v.name} and start it` : undefined}
                          >
                            Start
                          </button>
                          <button
                            className="btn danger"
                            style={{ flex: 1, padding: '3px 6px', fontSize: 11 }}
                            disabled={!isActive}
                            onClick={() => void requestModuleOp(m.id, 'stop')}
                          >
                            Stop
                          </button>
                          <button
                            className="btn"
                            style={{ flex: 1, padding: '3px 6px', fontSize: 11 }}
                            disabled={!isActive}
                            onClick={() => void requestModuleOp(m.id, 'restart')}
                          >
                            Restart
                          </button>
                        </div>
                      )}
                    </div>
                  );
                  });
                })}
              </div>
            );
          })}
        </div>
      </div>

      {selectedMod && (
        <div className="drawer">
          <div className="panel-head">
            <span>
              Module Detail: {selectedMod.name} ({selectedMod.id})
            </span>
            <button className="btn" onClick={() => setSelectedId(null)}>
              Close Drawer (stops log poll)
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr', gap: 12 }}>
            <div>
              <div style={{ color: 'var(--dim)', marginBottom: 8 }}>
                {selectedMod.description || 'Managed module'}
              </div>
              <table className="tbl mono">
                <thead>
                  <tr>
                    <th>Provides</th>
                    <th>Measured / Target</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedMod.provides.map((p, idx) => (
                    <tr key={p.topic}>
                      <td>{p.topic}</td>
                      <td>
                        {unmeasured(p) ? 'not measured (heavy topic; measure: true in the manifest)' : `${liteById.get(selectedMod.id)?.pr[idx] ?? 0} / ${p.hz || 1} Hz`}
                      </td>
                    </tr>
                  ))}
                  {selectedMod.provides.length === 0 && (
                    <tr>
                      <td colSpan={2} style={{ color: 'var(--dim2)' }}>No declared output topics</td>
                    </tr>
                  )}
                </tbody>
              </table>
              {selectedMod.requires.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 11 }} className="mono">
                  <span style={{ color: 'var(--dim)' }}>Requires: </span>
                  {selectedMod.requires.join(', ')}
                </div>
              )}
            </div>
            <div>
              <div style={{ fontSize: 11, color: 'var(--dim)', marginBottom: 4 }}>
                Tail Log (on-demand `/api/log/{selectedMod.id}`)
              </div>
              <div className="log-box">{logLines.length ? logLines.join('\n') : 'Loading logs...'}</div>
            </div>
          </div>
        </div>
      )}

      {impactModal && (
        <div className="modal-backdrop">
          <div className="modal-box">
            <h3 style={{ marginTop: 0 }}>Confirm Stop: {impactModal.impact.name}</h3>
            {impactModal.impact.stops_car && (
              <div className="pill" style={{ borderColor: 'var(--bad)', color: 'var(--bad)', marginBottom: 10 }}>
                Stopping this module breaks the driving chain ({impactModal.impact.motion_topic}).
              </div>
            )}
            <p style={{ color: 'var(--dim)' }}>Downstream modules depending on its topics:</p>
            <ul className="mono" style={{ fontSize: 12 }}>
              {(impactModal.impact.affected || []).map((a) => (
                <li key={a.id}>
                  {a.name} ({a.topics.join(', ')})
                </li>
              ))}
            </ul>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button className="btn" onClick={() => setImpactModal(null)}>
                Cancel
              </button>
              <button className="btn danger" onClick={() => void confirmImpactOp(false)}>
                Stop Only {impactModal.impact.id}
              </button>
              <button className="btn primary" onClick={() => void confirmImpactOp(true)}>
                Stop + Cascade
              </button>
            </div>
          </div>
        </div>
      )}

      {snapshotJson && (
        <div className="modal-backdrop" onClick={() => setSnapshotJson(null)}>
          <div className="modal-box" onClick={(e) => e.stopPropagation()}>
            <div className="panel-head">
              <span>AI Diagnostic Snapshot (`/api/snapshot`)</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  className="btn primary"
                  onClick={() => {
                    void navigator.clipboard?.writeText(JSON.stringify(snapshotJson, null, 2));
                    onToast('Snapshot JSON copied');
                  }}
                >
                  Copy JSON
                </button>
                <button className="btn" onClick={() => setSnapshotJson(null)}>
                  Close
                </button>
              </div>
            </div>
            <pre className="log-box" style={{ maxHeight: '60vh' }}>
              {JSON.stringify(snapshotJson, null, 2)}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}

/** A deadman action: runs only while pressed. Sends {hold: true} at half the deadman period while
 * the pointer (or key) is down and {hold: false} on release; the car stops it by itself if the
 * heartbeats stop (tab closed, WiFi lost). */
function HoldButton(props: { name: string; title?: string; deadmanMs: number; send: (hold: boolean) => Promise<unknown>; onError: (e: string) => void }) {
  const timer = useRef<number | null>(null);
  const [held, setHeld] = useState(false);
  const stop = () => {
    if (timer.current === null) return;
    window.clearInterval(timer.current);
    timer.current = null;
    setHeld(false);
    props.send(false).catch((e) => props.onError(String((e as Error).message ?? e)));
  };
  const start = () => {
    if (timer.current !== null) return;
    setHeld(true);
    const beat = () => props.send(true).catch((e) => { props.onError(String((e as Error).message ?? e)); stop(); });
    void beat();
    timer.current = window.setInterval(beat, Math.max(50, props.deadmanMs / 2));
  };
  useEffect(() => stop, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <button className={held ? 'btn primary' : 'btn'} title={`${props.title ?? ''} (hold to run)`}
      onPointerDown={start} onPointerUp={stop} onPointerLeave={stop} onPointerCancel={stop}
      onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') start(); }} onKeyUp={stop}>
      {props.name} · hold
    </button>
  );
}

