import assert from 'node:assert/strict';
import test from 'node:test';
import {bench, loadBody, lotBody, ready, receiptBody, receiver, release} from './harness.js';
import type {Lot, PackagingProof} from '../src/plant/lots.js';
import type {Dispatch} from '../src/market/dispatch.js';
import type {TerminationCase} from '../src/commission/termination.js';

type Desk = Awaited<ReturnType<typeof loadDesk>>;
async function loadDesk(h: Awaited<ReturnType<typeof bench>>, actor: 'brand' | 'plant' | 'warehouse' |
  'north' | 'south' | 'recipient' | 'lab' | 'outside' | 'register' | 'otherPlant' = 'brand') {
  return h.get<{
    winddown: TerminationCase;
    blocked: string[];
    allowed: string[];
    lots: {lot: string; backfilled: boolean; disposition: string; traceable: boolean;
      balances: {onHand: number; remainingLabels: number; shopReturns: number; goodsDestroyed: number}}[];
    dispatches: {dispatch: string; state: string; lines: {lot: string; qty: number; received: number | null;
      refused: number | null; short: number | null; destinationOutstanding: number;
      plantLineOutstanding: number}[]}[];
    dispositions: {id: string; type: string; units: number}[];
    confirmations: Record<string, {differences: Record<string, number>} | null>;
    filings: Record<string, {state: string} | null>;
    openItems: {code: string; ref: string; message: string}[];
    settled: boolean;
    traceableLots: string[];
  }>('/desk/termination/A1', actor);
}

const endBody = (at: string, version = 2) => ({
  agreement: 'A1', version, effectiveAt: at, agreementVersion: 'A1.2', reason: '品牌方决定结束委托',
});

async function endAgreement(h: Awaited<ReturnType<typeof bench>>, at: string) {
  return h.command<TerminationCase>('brand', 'end-agreement', endBody(at));
}

test('终止先锁定生效时间和适用版本，之后新批次登记被阻止', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  await release(h, seed);
  await h.rejected('brand', 'end-agreement',
    {...endBody(h.at()), agreementVersion: 'A1.99', version: 99}, 422, 'termination_version');
  const future = new Date(Date.parse(h.at()) + 60_000).toISOString();
  await h.rejected('brand', 'end-agreement', endBody(future), 422, 'future_effective_time');
  const winddown = await endAgreement(h, h.at());
  assert.equal(winddown.agreementVersion, 'A1.2');
  assert.equal(winddown.state, 'open');
  await h.rejected('brand', 'end-agreement', endBody(h.at(), 3), 409, 'agreement_ended');
  await h.rejected('plant', 'open-lot', lotBody(h, seed, 'L-after'), 409, 'agreement_ended');
  await h.rejected('brand', 'amend-agreement',
    {agreement: 'A1', version: 2, terms: seed.contract.terms, reason: '终止后变更'}, 409, 'agreement_ended');
  const desk = await loadDesk(h);
  assert.deepEqual(desk.blocked, ['open-lot', 'amend-agreement']);
  assert.ok(desk.allowed.includes('backfill-lot'));
});

test('补记只接受生效前的实际生产，生效后的货不能借旧编号变成存量', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const effectiveAt = h.advance();
  const winddown = await endAgreement(h, effectiveAt);
  const backfillInput = {...lotBody(h, seed, 'L-late', 20, 'S2'), agreement: 'A1'};
  await h.rejected('plant', 'backfill-lot', {...backfillInput, producedAt: effectiveAt},
    422, 'production_after_effective');
  const earlier = new Date(Date.parse(effectiveAt) - 60_000).toISOString();
  const backfilled = await h.command<Lot>('plant', 'backfill-lot',
    {...backfillInput, producedAt: earlier});
  assert.equal(backfilled.backfilled, true);
  assert.equal(backfilled.agreementVersion, 'A1.2');
  const desk = await loadDesk(h);
  assert.deepEqual(desk.lots.map(lot => [lot.lot, lot.backfilled]), [['L-late', true]]);
  assert.equal(desk.winddown.id, winddown.id);
});

test('在途发货保留实际签收拒收，终止记录不能替门店签收或清零', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const lot = await release(h, seed);
  await receiver(h);
  const dispatch = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 25, 'D1'));
  const winddown = await endAgreement(h, h.advance());
  const desk = await loadDesk(h);
  assert.ok(desk.openItems.some(item => item.code === 'in-transit-dispatch' && item.ref === 'D1'));
  await h.rejected('recipient', 'record-winddown-goods', {
    termination: winddown.id, lot: lot.id, dispatch: dispatch.id, type: 'shop-return', units: 1,
    occurredAt: h.at(), reference: 'return-1', disposition: 'W1', statement: '门店退件',
  }, 422, 'receipt_required');
  const ack = await h.command<Dispatch>('recipient', 'sign-dispatch',
    receiptBody(h, dispatch, lot, 20, 3));
  assert.deepEqual(ack.arrival?.lines[0]?.short, 2);
  const updated = await loadDesk(h);
  const line = updated.dispatches[0]?.lines[0];
  assert.deepEqual([line?.destinationOutstanding, line?.plantLineOutstanding], [20, 5]);
});

test('门店退件与标签销毁分别减少不同待办，数量受各自余额限制', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const lot = await release(h, seed);
  await receiver(h);
  const dispatch = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 25, 'D1'));
  const winddown = await endAgreement(h, h.advance());
  await h.command('recipient', 'sign-dispatch', receiptBody(h, dispatch, lot, 20, 3));
  const goods = {
    termination: winddown.id, lot: lot.id, dispatch: dispatch.id, type: 'shop-return', units: 20,
    occurredAt: h.advance(), reference: 'return-all', disposition: 'W1', statement: '卖场撤架退件',
  };
  await h.rejected('recipient', 'record-winddown-goods', {...goods, units: 21}, 422, 'disposition_quantity');
  await h.command('recipient', 'record-winddown-goods', goods);
  const afterReturn = await loadDesk(h);
  const lotRow = afterReturn.lots.find(row => row.lot === lot.id)!;
  assert.equal(lotRow.balances.onHand, 55);
  assert.equal(lotRow.balances.shopReturns, 20);
  assert.equal(lotRow.balances.remainingLabels, 6);
  await h.rejected('warehouse', 'destroy-winddown-labels', {
    termination: winddown.id, lot: lot.id, units: 7, occurredAt: h.at(), reference: 'label-burn',
    disposition: 'P1', statement: '剩余标签销毁',
  }, 422, 'disposition_quantity');
  await h.command('warehouse', 'destroy-winddown-labels', {
    termination: winddown.id, lot: lot.id, units: 6, occurredAt: h.advance(), reference: 'label-burn',
    disposition: 'P1', statement: '剩余标签销毁',
  });
  const afterBurn = await loadDesk(h);
  assert.equal(afterBurn.lots.find(row => row.lot === lot.id)?.balances.remainingLabels, 0);
  assert.equal(afterBurn.lots.find(row => row.lot === lot.id)?.balances.onHand, 55);
});

test('两地终止材料分别受理，一县补正不覆盖另一县回执，受理不能代替库存结清', async t => {
  const h = await bench();
  t.after(h.dispose);
  await ready(h);
  const winddown = await endAgreement(h, h.advance());
  const brandFiling = await h.command<{id: string; revision: number}>('brand', 'file-termination-report', {
    termination: winddown.id, sentAt: h.at(), document: '品牌终止材料',
  });
  const plantFiling = await h.command<{id: string; revision: number}>('plant', 'file-termination-report', {
    termination: winddown.id, sentAt: h.at(), document: '工厂终止材料',
  });
  await h.rejected('south', 'decide-termination-report',
    {filing: brandFiling.id, version: 1, state: 'accepted', respondedAt: h.at(), note: '受理', reference: 'NB1'},
    404, 'not_found');
  await h.command('north', 'decide-termination-report',
    {filing: brandFiling.id, version: 1, state: 'returned', respondedAt: h.advance(), note: '缺签章', reference: 'NB1'});
  await h.command('south', 'decide-termination-report',
    {filing: plantFiling.id, version: 1, state: 'accepted', respondedAt: h.at(), note: '受理', reference: 'NP1'});
  const corrected = await h.command<{resubmissions: unknown[]}>('brand', 'file-termination-report', {
    termination: winddown.id, version: 2, sentAt: h.advance(), document: '品牌补正材料',
  });
  assert.equal(corrected.resubmissions.length, 1);
  await h.command('north', 'decide-termination-report',
    {filing: brandFiling.id, version: 3, state: 'accepted', respondedAt: h.at(), note: '受理', reference: 'NB2'});
  const desk = await loadDesk(h);
  assert.equal(desk.filings.brand?.state, 'accepted');
  assert.equal(desk.filings.plant?.state, 'accepted');
  assert.ok(desk.openItems.length > 0);
  assert.ok(!desk.openItems.some(item => item.code.startsWith('termination-filing')));
  await h.rejected('brand', 'settle-termination',
    {termination: winddown.id, version: winddown.revision, document: 'close-1'},
    409, 'termination_open_items');
});

test('完整善后：补记、退件、销毁、双方确认和两地受理后才能真正结清', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  const lot = await release(h, seed, 'L1', 'S1');
  const backfillTime = h.at();
  h.advance();
  await receiver(h);
  const dispatch = await h.command<Dispatch>('warehouse', 'dispatch', loadBody(lot, 25, 'D1'));
  const effectiveAt = h.advance();
  const winddown = await endAgreement(h, effectiveAt);
  const backfilled = await h.command<Lot>('plant', 'backfill-lot', {
    ...lotBody(h, seed, 'L2', 20, 'S2'), agreement: 'A1', producedAt: backfillTime,
  });
  await h.command('recipient', 'sign-dispatch', receiptBody(h, dispatch, lot, 20, 3));

  await h.command('recipient', 'record-winddown-goods', {
    termination: winddown.id, lot: lot.id, dispatch: dispatch.id, type: 'shop-return', units: 20,
    occurredAt: h.advance(), reference: 'shop-return-1', disposition: 'W1', statement: '门店撤架退回',
  });
  await h.command('warehouse', 'record-winddown-goods', {
    termination: winddown.id, lot: lot.id, dispatch: dispatch.id, type: 'line-destroyed', units: 5,
    occurredAt: h.advance(), reference: 'line-gap-1', disposition: 'W2', statement: '拒收少件实物销毁',
  });
  await h.command('warehouse', 'record-winddown-goods', {
    termination: winddown.id, lot: lot.id, type: 'goods-destroyed', units: 55,
    occurredAt: h.advance(), reference: 'plant-burn-1', disposition: 'W3', statement: '厂内库存销毁',
  });
  await h.command('warehouse', 'destroy-winddown-labels', {
    termination: winddown.id, lot: lot.id, units: 6, occurredAt: h.at(), reference: 'label-burn-1',
    disposition: 'P1', statement: '剩余实贴标签销毁',
  });
  const packed: PackagingProof = {
    id: 'proof-L2', revision: 1, lot: backfilled.id, printRun: 'print-proof-L2',
    artworkFingerprint: backfilled.artworkFingerprint, printed: 30, applied: 20, destroyed: 4,
    retained: 6, witnessedAt: h.at(), operator: 'plant', statement: '补记批次实贴清点',
  };
  await h.command('plant', 'check-packaging', {
    lot: backfilled.id, version: 1, proof: packed.id, printRun: packed.printRun,
    artworkFingerprint: packed.artworkFingerprint, printed: packed.printed, applied: packed.applied,
    destroyed: packed.destroyed, retained: packed.retained, witnessedAt: packed.witnessedAt,
    statement: packed.statement,
  });
  await h.command('warehouse', 'record-winddown-goods', {
    termination: winddown.id, lot: backfilled.id, type: 'goods-destroyed', units: 20,
    occurredAt: h.advance(), reference: 'plant-burn-2', disposition: 'W4', statement: '补记批次未放行销毁',
  });
  await h.command('warehouse', 'destroy-winddown-labels', {
    termination: winddown.id, lot: backfilled.id, units: 6, occurredAt: h.at(), reference: 'label-burn-2',
    disposition: 'P2', statement: '补记批次标签销毁',
  });

  const totals = {unshipped: 0, labels: 0, returned: 20, destroyed: 80};
  await h.command('plant', 'confirm-winddown-stock', {
    termination: winddown.id, version: winddown.revision, ...totals, document: '工厂盘点单',
  });
  const brandCase = await h.command<TerminationCase>('brand', 'confirm-winddown-stock', {
    termination: winddown.id, version: 2, ...totals, document: '品牌核对单',
  });
  assert.deepEqual(brandCase.confirmations.plant?.unshipped, 0);
  const mismatch = await loadDesk(h);
  assert.equal(mismatch.confirmations.brand?.differences.destroyed, 0);

  const brandFiling = await h.command<{id: string}>('brand', 'file-termination-report', {
    termination: winddown.id, sentAt: h.at(), document: '品牌终止申报',
  });
  const plantFiling = await h.command<{id: string}>('plant', 'file-termination-report', {
    termination: winddown.id, sentAt: h.at(), document: '工厂终止申报',
  });
  await h.command('north', 'decide-termination-report',
    {filing: brandFiling.id, version: 1, state: 'accepted', respondedAt: h.advance(), note: '受理', reference: 'A-N'});
  await h.command('south', 'decide-termination-report',
    {filing: plantFiling.id, version: 1, state: 'accepted', respondedAt: h.at(), note: '受理', reference: 'A-S'});

  const pending = await loadDesk(h);
  assert.equal(pending.openItems.length, 0);
  const settled = await h.command<TerminationCase>('brand', 'settle-termination',
    {termination: winddown.id, version: brandCase.revision, document: 'final-close'});
  assert.equal(settled.state, 'settled');
  assert.equal(settled.settlement?.document, 'final-close');

  await h.rejected('warehouse', 'record-winddown-goods', {
    termination: winddown.id, lot: lot.id, type: 'goods-destroyed', units: 1, occurredAt: h.at(),
    reference: 'late-burn', disposition: 'W5', statement: '结清后追加',
  }, 409, 'termination_settled');
  await h.rejected('brand', 'confirm-winddown-stock', {
    termination: winddown.id, version: 99, ...totals, document: '重复确认',
  }, 409, 'termination_settled');
  const finalDesk = await loadDesk(h);
  assert.equal(finalDesk.settled, true);
  assert.deepEqual(finalDesk.traceableLots, ['L1']);
  const trace = await h.get<{lot: {id: string; disposition: string}}>('/desk/lot/L1', 'brand');
  assert.equal(trace.lot.disposition, 'released');
  const publicTrace = await h.get<{lot: string}>('/trace/lot/L1');
  assert.equal(publicTrace.lot, 'L1');
  assert.equal((await h.call('/trace/lot/L2')).status, 404);
  const history = await h.get<{events: {kind: string}[]}>('/desk/lot-history/L1?limit=20', 'brand');
  assert.ok(history.events.some(event => event.kind === 'stock.shop-returned'));
  assert.ok(history.events.some(event => event.kind === 'stock.labels-destroyed'));
  const countyDesk = await loadDesk(h, 'north');
  assert.equal(countyDesk.settled, true);
  assert.equal((await h.call('/desk/termination/A1', 'outside')).status, 404);
});

test('数量申报与台账不符时工作台显示差异，补齐前不能结清', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  await release(h, seed);
  const winddown = await endAgreement(h, h.advance());
  await h.command('brand', 'confirm-winddown-stock', {
    termination: winddown.id, version: 1, unshipped: 99, labels: 6, returned: 0, destroyed: 0,
    document: '品牌初盘',
  });
  const desk = await loadDesk(h);
  const difference = desk.openItems.find(item => item.code === 'assertion-difference' && item.ref === 'brand');
  assert.ok(difference);
  assert.equal(desk.confirmations.brand?.differences.unshipped, 39);
  assert.equal(desk.confirmations.plant, null);
});

test('未终止的委托没有工作台，岗位越界访问返回不存在', async t => {
  const h = await bench();
  t.after(h.dispose);
  await ready(h);
  assert.equal((await h.call('/desk/termination/A1', 'brand')).status, 404);
  await endAgreement(h, h.advance());
  assert.equal((await h.call('/desk/termination/A1', 'outside')).status, 404);
  assert.equal((await h.call('/desk/termination/A1', 'register')).status, 403);
});

test('检验报告和包装清点等已放行记录在终止后仍可继续查询', async t => {
  const h = await bench();
  t.after(h.dispose);
  const seed = await ready(h);
  await release(h, seed);
  await endAgreement(h, h.advance());
  const view = await h.get<{release: {inspections: {id: string}[]; packaging: {id: string}[]};
    lot: {disposition: string}}>('/desk/lot/L1', 'plant');
  assert.ok(view.release.inspections.some(item => item.id === 'lab-L1'));
  assert.ok(view.release.packaging.some(item => item.id === 'proof-L1'));
  assert.equal(view.lot.disposition, 'released');
});
