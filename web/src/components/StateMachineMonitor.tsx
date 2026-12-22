import { useEffect, useState } from 'react';
import { arrayCount, stateExplanation, stateLabels, stringJson, appendTransition } from '../protocol/stateMonitor';

type Sample = { msg: Record<string, unknown>; received: number; gap: boolean };
function useTopic(token: string, topic: string, hz: number) {
  const [sample, setSample] = useState<Sample | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    setSample(null); setError(false);
    let lastReceived = 0, lastPublished = 0, lastState = '';
    let disconnected = false;
    const stream = new EventSource(`/api/ros/watch?topic=${encodeURIComponent(topic)}&hz=${hz}&arrays=2&token=${encodeURIComponent(token)}`);
    stream.onmessage = event => {
      try {
        const data = JSON.parse(event.data) as {msg?: Record<string, unknown>};
        if (data.msg) {
          const received = Date.now();
          const gap = disconnected || (lastReceived > 0 && received-lastReceived > 2000);
          lastReceived = received;
          const observed = stringJson(data.msg)?.state;
          const code = typeof observed === 'string' ? observed : '';
          // Consume every transition; limit unchanged debug renders to 5 Hz.
          if (hz === 0 && code === lastState && received-lastPublished < 200 && !gap) return;
          lastState=code; lastPublished=received; disconnected=false;
          setSample({msg:data.msg,received,gap}); setError(false);
        }
      } catch { setError(true); }
    };
    stream.onerror = () => { disconnected = true; setError(true); };
    return () => stream.close();
  }, [token, topic, hz]);
  return {sample,error};
}
function num(value: unknown, digits=2) { return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—'; }
const clock = (t:number) => new Date(t).toLocaleTimeString('ko-KR',{hour12:false,timeZone:'Asia/Seoul'});

export function StateMachineMonitor({token,onClose}:{token:string;onClose:()=>void}) {
  // Three monitor streams + the board stream leave HTTP/1.1 command connections free.
  const debug = useTopic(token,'/state_machine/debug',0);
  const state = debug;
  const guard = useTopic(token,'/ppc/status',2);
  const path = useTopic(token,'/planner/avoidance/static_otwpnts',3);
  const [now,setNow] = useState(Date.now());
  const [history,setHistory] = useState<{state:string;at:number;gap:boolean}[]>([]);
  useEffect(()=>{const timer=setInterval(()=>setNow(Date.now()),500);return()=>clearInterval(timer)},[]);
  useEffect(()=>setHistory([]),[token]);
  useEffect(()=>{
    const sample=state.sample;
    const value=stringJson(sample?.msg)?.state;
    if(typeof value!=='string' || !sample) return;
    setHistory(previous=>appendTransition(previous,value,sample.received,sample.gap));
  },[state.sample]);
  const stateValue=stringJson(state.sample?.msg)?.state;
  const current=typeof stateValue==='string'?stateValue:null;
  const fresh=(s:Sample|null)=>!!s && now-s.received<2000;
  const live=fresh(state.sample)&&!state.error;
  const d=fresh(debug.sample)?stringJson(debug.sample?.msg):null;
  const g=fresh(guard.sample)?stringJson(guard.sample?.msg):null;
  const candidates=fresh(path.sample)?arrayCount(path.sample?.msg.wpnts):null;
  const gb=d?.gb_free as {is_free?:boolean;obs?:{id:number;gap:number;free_dist?:number;blocked:boolean}[]}|undefined;
  const duration=history[0]?Math.max(0,((state.sample?.received??now)-history[0].at)/1000).toFixed(1):'—';
  return <section role="dialog" aria-label="State Machine 실시간" style={{position:'fixed',right:18,bottom:18,width:'min(720px, calc(100vw - 36px))',maxHeight:'75vh',overflow:'auto',zIndex:40,background:'var(--panel, #101827)',border:'1px solid #476382',borderRadius:12,padding:16,boxShadow:'0 12px 48px #0009'}}>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:12}}>
      <strong>STATE MACHINE · 실시간</strong><button className="btn" onClick={onClose}>닫기</button>
    </div>
    <div style={{display:'flex',alignItems:'baseline',gap:12,marginTop:12}}>
      <strong style={{fontSize:25,color:live?'#72d8c0':'#f4bc72'}}>{current??'수신 대기'}</strong>
      <span>{current?stateLabels[current]??'':''}</span>
      <span style={{marginLeft:'auto',color:live?'#72d8c0':'#f4bc72'}}>{live?'LIVE':'수신 없음'}</span>
    </div>
    <div style={{color:'var(--dim)',fontSize:12,marginTop:4}}>관측된 상태 유지 {duration}초 · 마지막 수신 {state.sample?clock(state.sample.received):'—'}</div>
    <p style={{lineHeight:1.5}}>{stateExplanation(current,candidates,live)}</p>
    <div style={{display:'grid',gridTemplateColumns:'repeat(3,1fr)',gap:10,fontSize:13}}>
      <div>선택 경로<br/><strong>{typeof d?.src==='string'?d.src:'—'}</strong></div>
      <div>관심 장애물<br/><strong>{num(d?.n_obs,0)}개</strong></div>
      <div>정적 회피 후보<br/><strong>{candidates===null?'미수신':`${candidates} points`}</strong></div>
      <div>PPC<br/><strong>{g?g.enabled?'ON':'OFF':'미수신'}</strong> · {g?g.ready?'입력 정상':`입력 대기 ${Array.isArray(g.stale)?g.stale.join(', '):''}`:''}</div>
      <div>차량 속도<br/><strong>{num(d?.cur_vs)} m/s</strong></div>
      <div>PPC 계산 속도 (제한 전)<br/><strong>{num(g?.raw_speed)} m/s</strong></div>
    </div>
    <div style={{marginTop:12,fontSize:13}}>기본 경로: {gb?.is_free===true?'통과 가능':gb?.is_free===false?'장애물로 막힘':'미수신'}
      {gb?.obs?.filter(o=>o.blocked).slice(0,3).map(o=><div key={o.id}>장애물 #{o.id} · 전방 {num(o.gap)} m · 계산 여유 {num(o.free_dist)} m</div>)}
    </div>
    <details style={{marginTop:12}}><summary>상태 판단 원본</summary><pre style={{fontSize:11,whiteSpace:'pre-wrap'}}>{JSON.stringify(d,null,2)??'미수신'}</pre></details>
    <div style={{marginTop:14,display:'flex',justifyContent:'space-between'}}><strong>상태 전환 기록</strong><button className="btn" onClick={()=>setHistory([])}>기록 지우기</button></div>
    <div style={{fontSize:11,color:'var(--dim)',margin:'6px 0'}}>이 창을 연 동안 수신한 전환만 표시합니다. 닫으면 구독이 종료됩니다.</div>
    <div style={{maxHeight:170,overflow:'auto'}}>{history.map((h,i)=><div key={`${h.at}-${i}`} style={{padding:'5px 0',borderBottom:'1px solid #29374b',fontSize:13}}>
      <span style={{color:'var(--dim)',marginRight:12}}>{clock(h.at)}</span>{h.gap?'수신 재개 · ':history[i+1]?`${history[i+1].state} → `:''}<strong>{h.state}</strong> · {stateLabels[h.state]??''}
    </div>)}</div>
  </section>;
}
