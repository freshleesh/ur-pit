import { useEffect, useRef, useState } from 'react';
import type { BoardClient } from '../protocol/clients';
import { startPpc, stopPpc } from '../protocol/ppc';

export function PpcControls({ board, token, disabled, onRefresh, onToast }: {
  board: BoardClient; token: string; disabled: boolean; onRefresh: () => void; onToast: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const generation = useRef(0);
  const pending = useRef<Promise<void> | null>(null);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const res = await board.getParams();
        const value = res.params.find(p => p.id === 'ppc_enabled')?.value;
        if (alive) setEnabled(typeof value === 'boolean' ? value : null);
      } catch { if (alive) setEnabled(null); }
      if (alive) timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => { alive = false; clearTimeout(timer); generation.current++; };
  }, [board]);
  const start = () => {
    if (pending.current) return;
    const current = ++generation.current;
    setBusy(true);
    const work = startPpc(board, token, () => generation.current !== current)
      .then(() => { setEnabled(true); onToast('PPC 켜짐 · 최대 1.5 m/s. 조종기 AUTO에서 주행합니다.'); })
      .catch(error => onToast(`PPC 시작 실패: ${(error as Error).message}`))
      .finally(() => { pending.current = null; setBusy(false); onRefresh(); });
    pending.current = work;
  };
  const stop = async () => {
    generation.current++;
    setBusy(true);
    try {
      await stopPpc(board, token, pending.current);
      setEnabled(false);
      onToast('PPC 꺼짐 · 주행 출력 0');
    } catch (error) { onToast(`PPC 끄기 실패: ${(error as Error).message}`); }
    finally { setBusy(false); }
  };
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
    <button className="btn" disabled={disabled || busy} onClick={start}
      title="정지 상태에서 PPC 선택 → 필요한 노드 시작 → 입력 확인 → 활성화. 최대 1.5 m/s.">
      {busy ? 'PPC 준비 중…' : 'PPC 켜기'}
    </button>
    <button className="btn" disabled={disabled} onClick={() => void stop()} title="PPC 주행 출력을 0으로 전환">PPC 끄기</button>
    <span style={{ color: enabled ? 'var(--ok)' : 'var(--dim)', fontSize: 12 }}>
      {enabled === null ? 'PPC 상태 미확인' : enabled ? 'PPC ON · ≤1.5 m/s' : 'PPC OFF'}
    </span>
  </span>;
}
