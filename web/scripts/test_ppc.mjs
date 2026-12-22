import assert from 'node:assert/strict';
import { startPpc, stopPpc } from '../.ppc-test/ppc.js';
function mock() {
  const calls=[];
  const b={
    runAction:async()=>{calls.push('check_stopped')},
    selectSlot:async()=>{calls.push('select')},
    moduleOp:async(id)=>{calls.push('start_'+id)},
    getSnapshot:async()=>({running:['gate','control'],slots:[{id:'control',active:'l1'}]}),
    setParams:async(u)=>{calls.push(u[0].value?'enable':'disable');return {ok:true}},
  };return {b,calls};
}
{
 const {b,calls}=mock();await startPpc(b,'test',()=>false,async()=>{});
 assert.deepEqual(calls,['check_stopped','select','start_control','start_gate','enable']);
}
{
 const {b,calls}=mock();b.runAction=async()=>{throw Error('car moving')};
 await assert.rejects(()=>startPpc(b,'test'),/moving/);assert.deepEqual(calls,[]);
}
{
 const {b,calls}=mock();let attempts=0;
 b.setParams=async(u)=>{calls.push(u[0].value?'enable':'disable');if(attempts++<2)throw Error('PPC inputs not ready');return {ok:true}};
 await startPpc(b,'test',()=>false,async()=>{});assert.equal(attempts,3);
}
{
 const {b,calls}=mock();b.getSnapshot=async()=>({slots:[{id:'control',active:'ff'}]});
 await assert.rejects(()=>startPpc(b,'test'),/selection changed/);assert.equal(calls.at(-1),'disable');assert(!calls.includes('enable'));
}
{
 const {b,calls}=mock();let cancelled=false;b.moduleOp=async()=>{cancelled=true};
 await assert.rejects(()=>startPpc(b,'test',()=>cancelled),/cancelled/);assert.equal(calls.at(-1),'disable');assert(!calls.includes('enable'));
}
{
 const {b,calls}=mock();b.setParams=async(u)=>{calls.push(u[0].value?'enable':'disable');if(u[0].value)throw Error('inputs not ready');return {ok:true}};
 await assert.rejects(()=>startPpc(b,'test',()=>false,async()=>{}),/not ready/);assert.equal(calls.at(-1),'disable');
}
console.log('PASS: start order, moving preflight refusal, readiness retry, external slot change, cancellation, timeout disarm');

{
 const {b,calls}=mock();let finish;
 const pending=new Promise(resolve=>{finish=resolve});
 await stopPpc(b,'test',pending);
 assert.deepEqual(calls,['disable']);
 finish();await pending;await new Promise(r=>setTimeout(r,0));
 assert.deepEqual(calls,['disable','disable']);
}
{
 const {b}=mock();b.setParams=async()=>({ok:false});
 await assert.rejects(()=>stopPpc(b,'test',null),/disable refused/);
}
console.log('PASS: OFF is immediate despite a blocked ON response; OFF repeats after ON settles; refusal is reported');
