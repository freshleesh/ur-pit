export const stateLabels: Record<string, string> = {
  GB_TRACK: '기본 경로 추종', RECOVERY: '기본 경로로 복귀', TRAILING: '장애물 뒤 감속·대기',
  OVERTAKE: '회피 경로 추종', START: '출발 경로 추종', FTGONLY: '빈 공간 주행', FTG_ONLY: '빈 공간 주행', ATTACK: '추월 접근',
};
export function arrayCount(value: unknown): number | null {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object' && '_len' in value && typeof value._len === 'number') return value._len;
  return null;
}
export function stringJson(message: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (typeof message?.data !== 'string') return null;
  try { const x: unknown = JSON.parse(message.data); return x && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : null; }
  catch { return null; }
}
export function stateExplanation(state: string | null, candidates: number | null, live: boolean) {
  if (!live) return '실시간 상태 수신이 끊겼습니다. 표시된 값은 마지막 수신값입니다.';
  if (state === 'TRAILING') return candidates === null ? '장애물 뒤 감속·대기 중 · 회피 후보 정보 미수신'
    : candidates > 0 ? '회피 후보는 생성됐지만 현재 선택된 상태는 TRAILING입니다. 후보 생성과 경로 채택은 다릅니다.'
    : '장애물 뒤 감속·대기 중 · 현재 정적 회피 후보 경로가 비어 있습니다.';
  if (state === 'OVERTAKE') return '상태 머신이 회피 경로를 선택했습니다. 실제 주행 여부는 PPC 활성화와 조종기 모드를 함께 확인하세요.';
  return state ? stateLabels[state] ?? state : '상태 메시지를 기다립니다.';
}

export function appendTransition(previous: {state:string;at:number;gap:boolean}[], state:string, at:number, gap:boolean) {
  if (previous[0]?.state===state && !gap) return previous;
  return [{state,at,gap},...previous].slice(0,40);
}
