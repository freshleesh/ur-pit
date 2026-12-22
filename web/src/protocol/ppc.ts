import type { BoardClient } from './clients';

export async function startPpc(board: Pick<BoardClient, 'runAction' | 'selectSlot' | 'moduleOp' | 'setParams' | 'getSnapshot'>,
  token: string, cancelled: () => boolean = () => false,
  pause: () => Promise<void> = () => new Promise(resolve => setTimeout(resolve, 500))) {
  const check = () => { if (cancelled()) throw new Error('PPC start cancelled'); };
  let selected = false;
  try {
    // The server checks actual odometry before any controller switch; the action also disarms an existing PPC.
    check();
    await board.runAction('ppc_prepare', token);
    check();
    await board.selectSlot('control', 'l1', token);
    selected = true;
    check();
    await board.moduleOp('control', 'start', token, { with_deps: true });
    check();
    await board.moduleOp('gate', 'start', token, { with_deps: true });
    let lastError = 'PPC inputs not ready';
    for (let i = 0; i < 20; i++) {
      check();
      const snapshot = await board.getSnapshot();
      const slots = snapshot.slots as { id: string; active: string }[] | undefined;
      if (slots?.find(s => s.id === 'control')?.active !== 'l1') throw new Error('Controller selection changed; PPC was not armed');
      if (!Array.isArray(snapshot.running) || !snapshot.running.includes('gate')) throw new Error('Drive gate is not running');
      check();
      try {
        // The guard accepts arming only with fresh inputs, one output publisher and a stationary vehicle.
        const result = await board.setParams([{ id: 'ppc_enabled', value: true }], token);
        check();
        if (!result.ok) throw new Error('PPC enable refused');
        return;
      } catch (error) {
        lastError = (error as Error).message;
        if (!/no answer|not ready|not available|unavailable/i.test(lastError)) throw error;
      }
      await pause();
    }
    throw new Error(lastError);
  } catch (error) {
    if (selected) {
      try { await board.setParams([{ id: 'ppc_enabled', value: false }], token); } catch { /* May be stopped already. */ }
    }
    throw error;
  }
}

// Do not queue the first OFF behind a potentially stalled ON HTTP response.
export async function stopPpc(board: Pick<BoardClient, 'setParams'>, token: string, pending: Promise<void> | null) {
  const disarm = async () => {
    const result = await board.setParams([{ id: 'ppc_enabled', value: false }], token);
    if (!result.ok) throw new Error('PPC disable refused');
  };
  const first = disarm();
  if (pending) void pending.then(disarm, disarm).catch(() => { /* The immediate request reports its own result. */ });
  await first;
}
