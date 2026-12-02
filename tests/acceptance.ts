import assert from 'node:assert/strict';
import {bench,loadBody,lotBody,lotTrace,ready,receiver,release,receiptBody} from './harness.js';
import type {Dispatch} from '../src/market/dispatch.js';

const h=await bench();
try {
  const seed=await ready(h);
  const lot=await release(h,seed);
  await receiver(h);
  const dispatch=await h.command<Dispatch>('warehouse','dispatch',loadBody(lot,30),'dispatch-first');
  const signed=await h.command<Dispatch>('recipient','sign-dispatch',receiptBody(h,dispatch,lot,30,0));
  assert.equal(signed.arrival?.lines[0]?.received,30);
  assert.equal((await lotTrace(h)).inventory.shippable,30);
  await h.command('brand','raise-recall',{recall:'C1',scope:{kind:'artwork',ref:seed.artwork.id},reason:'标签印件复核'});
  const publicLot=await h.get<{advice:string;label:{lines:string[]}}>('/trace/lot/'+lot.id);
  assert.equal(publicLot.advice,'停止销售并联系委托方');
  assert.equal(publicLot.label.lines.length,2);
  const current=(await lotTrace(h)).lot;
  await h.command('warehouse','confirm-containment',{
    recall:'C1',lot:lot.id,version:current.revision,containment:'P1',units:30,manifest:'physical-inventory',
  });
  await h.command('recipient','file-recovery',{
    recovery:'RC1',dispatch:dispatch.id,lot:lot.id,version:2,units:30,location:'destination',
    action:'secured',occurredAt:h.at(),reference:'local-proof',
  });
  await h.command('brand','close-recall',{recall:'C1',version:1,document:'closed-proof'});
  await h.reboot();
  assert.deepEqual(await h.get('/trace/lot/'+lot.id),publicLot);
  assert.deepEqual(await h.command('warehouse','dispatch',loadBody(lot,30),'dispatch-first'),dispatch);
  const status=await h.get<{recall:{status:string};progress:{accountedFor:boolean}[]}>('/desk/recall/C1','brand');
  assert.equal(status.recall.status,'closed');
  assert.equal(status.progress[0]?.accountedFor,true);

  const second=await release(h,seed,'L2','S2');
  const secondLoad=await h.command<Dispatch>('warehouse','dispatch',loadBody(second,10,'D2'),'dispatch-second');
  const effectiveAt=h.advance();
  const winddown=await h.command<{id:string;revision:number;agreementVersion:string}>(
    'brand','end-agreement',{agreement:'A1',version:2,effectiveAt,agreementVersion:'A1.2',reason:'委托到期结束'},
    'end-A1');
  assert.equal(winddown.agreementVersion,'A1.2');
  const backfilled=await h.command<{backfilled:boolean}>('plant','backfill-lot',{
    ...lotBody(h,seed,'L3',10,'S3'),agreement:'A1',
    producedAt:new Date(Date.parse(effectiveAt)-60_000).toISOString(),
  },'backfill-L3');
  assert.equal(backfilled.backfilled,true);
  const secondAck=await h.command<Dispatch>('recipient','sign-dispatch',
    receiptBody(h,secondLoad,second,8,2),'sign-D2');
  assert.equal(secondAck.arrival?.lines[0]?.short,0);
  await h.command('recipient','record-winddown-goods',{
    termination:winddown.id,lot:second.id,dispatch:secondLoad.id,type:'shop-return',units:8,
    occurredAt:h.advance(),reference:'return-D2',disposition:'T1',statement:'门店撤架退回',
  },'return-D2');
  await h.command('warehouse','record-winddown-goods',{
    termination:winddown.id,lot:second.id,dispatch:secondLoad.id,type:'line-destroyed',units:2,
    occurredAt:h.at(),reference:'gap-D2',disposition:'T2',statement:'拒收实物销毁',
  },'gap-D2');
  await h.command('warehouse','record-winddown-goods',{
    termination:winddown.id,lot:second.id,type:'goods-destroyed',units:58,
    occurredAt:h.advance(),reference:'burn-L2',disposition:'T3',statement:'厂内退回及库存销毁',
  },'burn-L2');
  await h.command('warehouse','destroy-winddown-labels',{
    termination:winddown.id,lot:second.id,units:6,occurredAt:h.at(),reference:'label-L2',
    disposition:'T4',statement:'剩余标签销毁',
  },'label-L2');
  await h.command('plant','check-packaging',{
    lot:'L3',version:1,proof:'proof-L3',printRun:'print-proof-L3',artworkFingerprint:second.artworkFingerprint,
    printed:20,applied:10,destroyed:4,retained:6,witnessedAt:h.at(),statement:'补记批次实贴清点',
  },'pack-L3');
  await h.command('warehouse','record-winddown-goods',{
    termination:winddown.id,lot:'L3',type:'goods-destroyed',units:10,occurredAt:h.advance(),
    reference:'burn-L3',disposition:'T5',statement:'补记批次未放行销毁',
  },'burn-L3');
  await h.command('warehouse','destroy-winddown-labels',{
    termination:winddown.id,lot:'L3',units:6,occurredAt:h.at(),reference:'label-L3',
    disposition:'T6',statement:'补记批次标签销毁',
  },'label-L3');
  await h.command('warehouse','record-winddown-goods',{
    termination:winddown.id,lot:lot.id,type:'goods-destroyed',units:30,occurredAt:h.advance(),
    reference:'burn-L1',disposition:'T7',statement:'召回隔离库存终止销毁',
  },'burn-L1');
  await h.command('warehouse','destroy-winddown-labels',{
    termination:winddown.id,lot:lot.id,units:6,occurredAt:h.at(),reference:'label-L1',
    disposition:'T8',statement:'L1剩余标签销毁',
  },'label-L1-closure');
  const totals={unshipped:0,labels:0,returned:8,destroyed:100};
  await h.command('plant','confirm-winddown-stock',{
    termination:winddown.id,version:winddown.revision,...totals,document:'工厂终止盘点',
  },'confirm-plant');
  const confirmed=await h.command<{revision:number}>('brand','confirm-winddown-stock',{
    termination:winddown.id,version:2,...totals,document:'品牌终止核对',
  },'confirm-brand');
  const brandFiling=await h.command<{id:string}>('brand','file-termination-report',{
    termination:winddown.id,sentAt:h.at(),document:'品牌终止材料',
  },'file-brand-termination');
  const plantFiling=await h.command<{id:string}>('plant','file-termination-report',{
    termination:winddown.id,sentAt:h.at(),document:'工厂终止材料',
  },'file-plant-termination');
  await h.command('north','decide-termination-report',{
    filing:brandFiling.id,version:1,state:'accepted',respondedAt:h.advance(),note:'受理',reference:'TN',
  },'decide-brand-termination');
  await h.command('south','decide-termination-report',{
    filing:plantFiling.id,version:1,state:'accepted',respondedAt:h.at(),note:'受理',reference:'TS',
  },'decide-plant-termination');
  const beforeSettle=await h.get<{openItems:unknown[];settled:boolean;traceableLots:string[]}>(
    '/desk/termination/A1','brand');
  assert.equal(beforeSettle.openItems.length,0);
  assert.deepEqual(beforeSettle.traceableLots,['L1','L2']);
  const settled=await h.command<{state:string}>('brand','settle-termination',{
    termination:winddown.id,version:confirmed.revision,document:'termination-closed',
  },'settle-A1');
  assert.equal(settled.state,'settled');
  await h.reboot();
  const afterReboot=await h.get<{settled:boolean;openItems:unknown[]}>(
    '/desk/termination/A1','south');
  assert.equal(afterReboot.settled,true);
  assert.equal(afterReboot.openItems.length,0);
  assert.equal((await h.get<{lot:string}>('/trace/lot/L2')).lot,'L2');
  assert.equal((await h.call('/trace/lot/L3')).status,404);
  console.log(JSON.stringify({
    lot:lot.id,received:signed.arrival?.lines[0]?.received,
    checks:['签署委托并双签标签','检验放行及门店签收','按实物结清召回','终止善后结清并保留放行追溯','重启后凭证和追溯一致'],
  }));
} finally {
  await h.dispose();
}
