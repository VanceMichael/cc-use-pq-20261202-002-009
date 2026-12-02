import type {Entity, Unit, View} from '../core/store.js';
import {member, role} from '../core/access.js';
import type {Actor} from '../core/access.js';
import {boundedTime, choice, fail, id, instant, integer, text, version} from '../core/input.js';
import type {Instant, Json} from '../core/input.js';
import {agreementParties, versionAt} from './agreement.js';
import type {Agreement, AgreementVersion} from './agreement.js';
import type {Party} from './registry.js';
import {approvedArtwork} from './artwork.js';
import {sourceLotLines} from '../plant/lots.js';
import type {Lot, PackagingProof} from '../plant/lots.js';
import type {Dispatch, RecoveryEntry} from '../market/dispatch.js';

interface StockAssertion {
  unshipped: number;
  labels: number;
  returned: number;
  destroyed: number;
  document: string;
  at: Instant;
  by: string;
}

export interface TerminationCase extends Entity {
  agreement: string;
  brand: string;
  plant: string;
  effectiveAt: Instant;
  agreementVersion: string;
  reason: string;
  openedAt: Instant;
  openedBy: string;
  confirmations: {brand?: StockAssertion; plant?: StockAssertion};
  state: 'open' | 'settled';
  settlement?: {at: Instant; by: string; document: string};
}

export type WinddownType = 'shop-return' | 'goods-destroyed' | 'line-destroyed' | 'label-destroyed';

export interface TerminationDisposition extends Entity {
  termination: string;
  lot: string;
  type: WinddownType;
  units: number;
  occurredAt: Instant;
  reference: string;
  statement: string;
  dispatch?: string;
  reportedBy: string;
}

interface TerminationFiling extends Entity {
  termination: string;
  side: 'brand' | 'plant';
  reporter: string;
  county: string;
  document: string;
  sentAt: Instant;
  state: 'sent' | 'accepted' | 'returned';
  decision?: {respondedAt: Instant; note: string; reference: string};
  resubmissions: Array<{at: Instant; document: string; state: 'returned';
    decision: NonNullable<TerminationFiling['decision']>}>;
}

interface OpenItem {
  code: string;
  message: string;
  ref: string;
}

const goodsTypes = ['shop-return', 'goods-destroyed', 'line-destroyed'] as const;

function openCase(tx: Unit, agreementId: string): TerminationCase {
  const item = tx.find<TerminationCase>('termination', agreementId);
  if (!item) {
    fail('not_found', '该委托尚未办理终止，善后工作台未开启', 404);
  }
  if (item.state === 'settled') {
    fail('termination_settled', '委托善后已经结清，不能再追加办理');
  }
  return item;
}

/**
 * 终止办理：先锁定生效时间与当时适用的委托版本，再关闭新批次登记。
 * 生效时间之后生产的货不允许借终止补记变成合格存量。
 */
export function endAgreement(tx: Unit, body: Json): TerminationCase {
  role(tx.actor, 'brand', 'plant');
  const item = tx.require<Agreement>('agreement', id(body, 'agreement'));
  member(tx.actor, tx.actor.role === 'brand' ? item.brand : item.plant);
  if (item.state === 'ended') {
    fail('agreement_ended', '该委托已终止');
  }
  const effectiveAt = instant(body.effectiveAt);
  if (effectiveAt > tx.at) {
    fail('future_effective_time', '终止生效时间不能晚于办理时间', 422);
  }
  const applicable = versionAt(tx, item.id, effectiveAt);
  if (id(body, 'agreementVersion') !== applicable.id) {
    fail('termination_version', '终止适用的委托版本与生效时间不匹配', 422);
  }
  if (effectiveAt >= applicable.terms.validUntil) {
    fail('agreement_period', '终止生效时间不在适用委托版本的有效期内', 422);
  }
  tx.assertVersion(item, version(body));
  const lateLots = tx.all<Lot>('lot').filter(lot =>
    lot.agreementId === item.id && lot.producedAt >= effectiveAt);
  if (lateLots.length) {
    fail('production_after_effective',
      '存在生效时间之后生产的批次，不能随终止转为存量：' + lateLots.map(lot => lot.id).join('、'), 422);
  }
  const reason = text(body, 'reason', 300);
  const ended = {at: tx.at, reason, by: tx.actor.id, effectiveAt, agreementVersion: applicable.id};
  tx.change('agreement', item, {state: 'ended', ended});
  const winddown = tx.insert<TerminationCase>('termination', {
    id: item.id, revision: 1, agreement: item.id, brand: item.brand, plant: item.plant,
    effectiveAt, agreementVersion: applicable.id, reason, openedAt: tx.at, openedBy: tx.actor.id,
    confirmations: {}, state: 'open',
  });
  tx.audit({kind: 'agreement.ended', subject: item.id, orgs: agreementParties(item),
    detail: {...ended, termination: winddown.id}});
  tx.audit({kind: 'termination.opened', subject: item.id, orgs: agreementParties(item),
    detail: {effectiveAt, agreementVersion: applicable.id}});
  return winddown;
}

/**
 * 已生产事实补记：只接受终止生效之前的实际生产，按生产时间对应的签署版本、
 * 标签和容量口径入册，并永久标记为补记批次。生效后的生产在此被拒绝。
 */
export function backfillLot(tx: Unit, body: Json): Lot {
  role(tx.actor, 'plant');
  const agreementId = id(body, 'agreement');
  const agreement = tx.require<Agreement>('agreement', agreementId);
  member(tx.actor, agreement.plant);
  const winddown = openCase(tx, agreementId);
  const producedAt = instant(body.producedAt);
  if (producedAt >= winddown.effectiveAt) {
    fail('production_after_effective', '终止生效后擅自生产的货不能补记为合格存量', 422);
  }
  const contract = versionAt(tx, agreementId, producedAt);
  if (text(body, 'agreementVersion') !== contract.id) {
    fail('outdated_agreement', '补记批次生产时间对应另一份已签版本', 422);
  }
  boundedTime(producedAt, contract.issuedAt, tx.at);
  const artwork = approvedArtwork(tx, id(body, 'artwork'), contract.id, producedAt);
  const produced = integer(body, 'produced', 1, 2_000_000);
  const reserved = tx.all<Lot>('lot').filter(lot => lot.agreementVersion === contract.id)
    .reduce((sum, lot) => sum + lot.produced, 0);
  if (reserved + produced > contract.terms.maxUnits) {
    fail('agreement_capacity', '登记产量超过该委托版本的上限', 422);
  }
  const lot = tx.insert<Lot>('lot', {
    id: id(body, 'lot'), revision: 1, agreementId, agreementVersion: contract.id, artwork: artwork.id,
    artworkFingerprint: artwork.fingerprint, brand: contract.brand, plant: contract.plant,
    produced, producedAt, bookedAt: tx.at, sources: sourceLotLines(body),
    disposition: 'open', backfilled: true,
  });
  tx.audit({kind: 'termination.lot-backfilled', subject: lot.id, orgs: agreementParties(lot),
    detail: {termination: winddown.id, producedAt, produced, contract: contract.id, artwork: artwork.id}});
  return lot;
}

export function confirmWinddownStock(tx: Unit, body: Json): TerminationCase {
  role(tx.actor, 'brand', 'plant');
  const winddown = openCase(tx, id(body, 'termination'));
  member(tx.actor, winddown[tx.actor.role === 'brand' ? 'brand' : 'plant']);
  tx.assertVersion(winddown, version(body));
  const side = tx.actor.role === 'brand' ? 'brand' : 'plant';
  const assertion: StockAssertion = {
    unshipped: integer(body, 'unshipped', 0, 2_000_000),
    labels: integer(body, 'labels', 0, 3_000_000),
    returned: integer(body, 'returned', 0, 2_000_000),
    destroyed: integer(body, 'destroyed', 0, 2_000_000),
    document: text(body, 'document', 260),
    at: tx.at,
    by: tx.actor.id,
  };
  const next = tx.change('termination', winddown,
    {confirmations: {...winddown.confirmations, [side]: assertion}});
  tx.audit({kind: 'termination.stock-confirmed', subject: winddown.agreement,
    orgs: agreementParties(winddown), detail: {side, ...assertion}});
  return next;
}

function agreementLots(view: View, winddown: TerminationCase): Lot[] {
  return view.all<Lot>('lot').filter(lot => lot.agreementId === winddown.agreement);
}

function lotDispositions(view: View, lotId: string): TerminationDisposition[] {
  return view.all<TerminationDisposition>('terminationDisposition').filter(item => item.lot === lotId);
}

function lotRecoveries(view: View, lotId: string): RecoveryEntry[] {
  return view.all<RecoveryEntry>('recovery').filter(item => item.lot === lotId);
}

function latestPackaging(view: View, lot: Lot): PackagingProof | undefined {
  return view.all<PackagingProof>('packaging').filter(proof => proof.lot === lot.id)
    .sort((left, right) => left.witnessedAt.localeCompare(right.witnessedAt)).at(-1);
}

/** 厂内实物余额：产量扣除已发货，退回入库加回，已销毁扣减；隔离仍是实物，不扣减。 */
export function onHandUnits(view: View, lot: Lot): number {
  const allocated = view.all<Dispatch>('dispatch')
    .filter(dispatch => dispatch.state !== 'cancelled')
    .reduce((sum, dispatch) =>
      sum + dispatch.lines.filter(line => line.lot === lot.id).reduce((n, line) => n + line.qty, 0), 0);
  const securedBack = lotRecoveries(view, lot.id)
    .filter(entry => entry.location === 'plant' && entry.action === 'secured')
    .reduce((sum, entry) => sum + entry.units, 0);
  const returned = lotDispositions(view, lot.id)
    .filter(item => item.type === 'shop-return').reduce((sum, item) => sum + item.units, 0);
  const destroyed = lotDispositions(view, lot.id)
    .filter(item => item.type === 'goods-destroyed').reduce((sum, item) => sum + item.units, 0);
  return lot.produced - allocated + securedBack + returned - destroyed;
}

function remainingLabels(view: View, lot: Lot): number {
  const proof = latestPackaging(view, lot);
  const destroyed = lotDispositions(view, lot.id)
    .filter(item => item.type === 'label-destroyed').reduce((sum, item) => sum + item.units, 0);
  return (proof?.retained ?? 0) - destroyed;
}

function lineReceipt(dispatch: Dispatch, lotId: string) {
  return dispatch.arrival?.lines.find(line => line.lot === lotId);
}

/** 门店端未结清：实际签收后仍在门店、尚未退回或处置的数量。 */
function destinationOutstanding(view: View, dispatch: Dispatch, lotId: string): number {
  const receipt = lineReceipt(dispatch, lotId);
  if (!receipt) {
    return 0;
  }
  const shopReturns = lotDispositions(view, lotId)
    .filter(item => item.type === 'shop-return' && item.dispatch === dispatch.id)
    .reduce((sum, item) => sum + item.units, 0);
  const localRecovery = lotRecoveries(view, lotId)
    .filter(entry => entry.dispatch === dispatch.id && entry.location === 'destination')
    .reduce((sum, entry) => sum + entry.units, 0);
  return receipt.received - shopReturns - localRecovery;
}

/** 发货行厂方缺口：拒收与少件必须有销毁或召回处置凭据，不能被终止记录自动清零。 */
function plantLineOutstanding(view: View, dispatch: Dispatch, lotId: string): number {
  const receipt = lineReceipt(dispatch, lotId);
  if (!receipt) {
    return 0;
  }
  const lineDestroyed = lotDispositions(view, lotId)
    .filter(item => item.type === 'line-destroyed' && item.dispatch === dispatch.id)
    .reduce((sum, item) => sum + item.units, 0);
  const plantRecovery = lotRecoveries(view, lotId)
    .filter(entry => entry.dispatch === dispatch.id && entry.location === 'plant')
    .reduce((sum, entry) => sum + entry.units, 0);
  return receipt.refused + receipt.short - lineDestroyed - plantRecovery;
}

function assertReferenceFresh(tx: Unit, reference: string): void {
  if (tx.all<TerminationDisposition>('terminationDisposition').some(item =>
    item.reference === reference && item.reportedBy.split(':')[0] === tx.actor.org)) {
    fail('disposition_reference', '该处置凭证已经登记', 422);
  }
}

/**
 * 实物处置统一入口，三类货物凭据分别减少不同待办：
 * shop-return 凭门店实际退件增加厂内存量；goods-destroyed 销毁厂内实物；
 * line-destroyed 凭销毁凭据结清发货行的拒收/少件缺口。
 */
export function recordWinddownGoods(tx: Unit, body: Json): TerminationDisposition {
  role(tx.actor, 'warehouse');
  const winddown = openCase(tx, id(body, 'termination'));
  const type = choice(body, 'type', goodsTypes);
  const lot = tx.require<Lot>('lot', id(body, 'lot'));
  if (lot.agreementId !== winddown.agreement) {
    fail('not_found', '记录不存在', 404);
  }
  const occurredAt = instant(body.occurredAt);
  boundedTime(occurredAt, winddown.effectiveAt, tx.at);
  const reference = id(body, 'reference');
  assertReferenceFresh(tx, reference);
  const units = integer(body, 'units', 1, lot.produced);
  const statement = text(body, 'statement', 400);
  let dispatch: Dispatch | undefined;
  if (type === 'shop-return') {
    dispatch = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
    member(tx.actor, dispatch.destination);
    const line = dispatch.lines.find(entry => entry.lot === lot.id);
    if (!line || dispatch.state === 'cancelled') {
      fail('recovery_missing_scope', '退件必须对应有效发货行', 422);
    }
    if (dispatch.state !== 'signed') {
      fail('receipt_required', '在途单位须保留实际签收或拒收，不能用终止记录替门店签收', 422);
    }
    const limit = destinationOutstanding(tx, dispatch, lot.id);
    if (units > limit) {
      fail('disposition_quantity', '退件数超过该行门店实际持有且未结清的数量', 422);
    }
  } else if (type === 'line-destroyed') {
    dispatch = tx.require<Dispatch>('dispatch', id(body, 'dispatch'));
    member(tx.actor, winddown.plant);
    const line = dispatch.lines.find(entry => entry.lot === lot.id);
    if (!line || dispatch.state === 'cancelled') {
      fail('recovery_missing_scope', '销毁凭据必须对应有效发货行', 422);
    }
    if (dispatch.state !== 'signed') {
      fail('receipt_required', '在途单位须先完成实际签收或拒收登记', 422);
    }
    if (units > plantLineOutstanding(tx, dispatch, lot.id)) {
      fail('disposition_quantity', '销毁数超过该行拒收与少件的未结清缺口', 422);
    }
  } else {
    member(tx.actor, winddown.plant);
    if (units > onHandUnits(tx, lot)) {
      fail('disposition_quantity', '销毁数超过厂内实际结存数量', 422);
    }
  }
  const entry = tx.insert<TerminationDisposition>('terminationDisposition', {
    id: id(body, 'disposition'), revision: 1, termination: winddown.id, lot: lot.id, type, units,
    occurredAt, reference, statement, dispatch: dispatch?.id,
    reportedBy: tx.actor.org + ':' + tx.actor.id,
  });
  const orgs = new Set(agreementParties(lot));
  if (dispatch) {
    orgs.add(dispatch.destination);
  }
  const kind = type === 'shop-return' ? 'stock.shop-returned'
    : type === 'goods-destroyed' ? 'stock.goods-destroyed' : 'stock.line-destroyed';
  tx.audit({kind, subject: lot.id, orgs: [...orgs],
    detail: {termination: winddown.id, disposition: entry.id, units, dispatch: dispatch?.id, reference}});
  return entry;
}

/** 原工厂实贴标签的剩余部分销毁，只减少“剩余标签”待办，不动货物数量。 */
export function destroyWinddownLabels(tx: Unit, body: Json): TerminationDisposition {
  role(tx.actor, 'warehouse');
  const winddown = openCase(tx, id(body, 'termination'));
  const lot = tx.require<Lot>('lot', id(body, 'lot'));
  member(tx.actor, winddown.plant);
  if (lot.agreementId !== winddown.agreement) {
    fail('not_found', '记录不存在', 404);
  }
  const occurredAt = instant(body.occurredAt);
  boundedTime(occurredAt, winddown.effectiveAt, tx.at);
  const reference = id(body, 'reference');
  assertReferenceFresh(tx, reference);
  const units = integer(body, 'units', 1, lot.produced);
  if (units > remainingLabels(tx, lot)) {
    fail('disposition_quantity', '销毁数超过该批次清点记录中的剩余标签数', 422);
  }
  const entry = tx.insert<TerminationDisposition>('terminationDisposition', {
    id: id(body, 'disposition'), revision: 1, termination: winddown.id, lot: lot.id,
    type: 'label-destroyed', units, occurredAt, reference,
    statement: text(body, 'statement', 400), reportedBy: tx.actor.org + ':' + tx.actor.id,
  });
  tx.audit({kind: 'stock.labels-destroyed', subject: lot.id, orgs: agreementParties(lot),
    detail: {termination: winddown.id, disposition: entry.id, units, reference}});
  return entry;
}

function filingKey(terminationId: string, side: 'brand' | 'plant'): string {
  return terminationId + '.' + side;
}

export function fileTerminationReport(tx: Unit, body: Json): TerminationFiling {
  role(tx.actor, 'brand', 'plant');
  const winddown = openCase(tx, id(body, 'termination'));
  const side = tx.actor.role === 'brand' ? 'brand' : 'plant';
  member(tx.actor, winddown[side]);
  const party = tx.require<Party>('party', tx.actor.org);
  const key = filingKey(winddown.id, side);
  const existing = tx.find<TerminationFiling>('terminationFiling', key);
  const sentAt = instant(body.sentAt);
  boundedTime(sentAt, winddown.effectiveAt, tx.at);
  const document = text(body, 'document', 260);
  let next: TerminationFiling;
  let resubmitted = false;
  if (existing) {
    tx.assertVersion(existing, version(body));
    if (existing.state !== 'returned' || !existing.decision) {
      fail('filing_state', '只有被退回的终止材料可以补正重报', 422);
    }
    boundedTime(sentAt, existing.decision.respondedAt, tx.at);
    next = tx.change('terminationFiling', existing, {
      document, sentAt, state: 'sent', decision: undefined,
      resubmissions: [...existing.resubmissions, {
        at: existing.sentAt, document: existing.document,
        state: 'returned', decision: existing.decision,
      }],
    });
    resubmitted = true;
  } else {
    next = tx.insert<TerminationFiling>('terminationFiling', {
      id: key, revision: 1, termination: winddown.id, side, reporter: party.id, county: party.county,
      document, sentAt, state: 'sent', resubmissions: [],
    });
  }
  tx.audit({kind: resubmitted ? 'filing.termination-resubmitted' : 'filing.termination-sent',
    subject: winddown.agreement, orgs: [party.id, party.county],
    detail: {termination: winddown.id, side, county: party.county, filing: next.id}});
  return next;
}

export function decideTerminationReport(tx: Unit, body: Json): TerminationFiling {
  role(tx.actor, 'regulator');
  const item = tx.require<TerminationFiling>('terminationFiling', text(body, 'filing', 130));
  member(tx.actor, item.county);
  tx.assertVersion(item, version(body));
  if (item.state !== 'sent') {
    fail('filing_state', '只能对待处理的终止材料登记受理结果', 422);
  }
  const verdict = choice(body, 'state', ['accepted', 'returned'] as const);
  const respondedAt = instant(body.respondedAt);
  boundedTime(respondedAt, item.sentAt, tx.at);
  const decision = {respondedAt, note: text(body, 'note', 260), reference: id(body, 'reference')};
  const next = tx.change('terminationFiling', item, {state: verdict, decision});
  tx.audit({kind: 'filing.termination-' + verdict, subject: item.termination, orgs: [item.reporter, item.county],
    detail: {filing: item.id, side: item.side, revision: next.revision, reference: decision.reference}});
  return next;
}

interface LedgerTotals {
  unshipped: number;
  labels: number;
  returned: number;
  destroyed: number;
}

function ledgerTotals(view: View, lots: Lot[]): LedgerTotals {
  return lots.reduce((totals, lot) => {
    const dispositions = lotDispositions(view, lot.id);
    totals.unshipped += onHandUnits(view, lot);
    totals.labels += remainingLabels(view, lot);
    totals.returned += dispositions.filter(item => item.type === 'shop-return')
      .reduce((sum, item) => sum + item.units, 0);
    totals.destroyed += dispositions.filter(item => item.type === 'goods-destroyed' ||
      item.type === 'line-destroyed').reduce((sum, item) => sum + item.units, 0);
    return totals;
  }, {unshipped: 0, labels: 0, returned: 0, destroyed: 0});
}

function deskOpenItems(view: View, winddown: TerminationCase, lots: Lot[],
  dispatches: Dispatch[], totals: LedgerTotals): OpenItem[] {
  const items: OpenItem[] = [];
  for (const lot of lots) {
    const onHand = onHandUnits(view, lot);
    if (onHand > 0) {
      items.push({code: 'unshipped-stock', ref: lot.id,
        message: '厂内仍有未处置实物 ' + onHand + ' 件，须退回入库或销毁并留凭据'});
    }
    const labels = remainingLabels(view, lot);
    if (labels > 0) {
      items.push({code: 'remaining-labels', ref: lot.id,
        message: '仍有剩余标签 ' + labels + ' 枚，须登记销毁凭据'});
    }
  }
  for (const dispatch of dispatches) {
    for (const line of dispatch.lines) {
      if (!lots.some(lot => lot.id === line.lot)) {
        continue;
      }
      if (dispatch.state === 'in-transit') {
        items.push({code: 'in-transit-dispatch', ref: dispatch.id,
          message: '发货单仍在途，须保留门店实际签收或拒收，不得自动签收或清零'});
      }
      if (dispatch.state === 'signed') {
        const destination = destinationOutstanding(view, dispatch, line.lot);
        if (destination > 0) {
          items.push({code: 'destination-goods-pending', ref: dispatch.id + '/' + line.lot,
            message: '门店仍持有 ' + destination + ' 件未退回或未处置'});
        }
        const plantGap = plantLineOutstanding(view, dispatch, line.lot);
        if (plantGap > 0) {
          items.push({code: 'line-gap-pending', ref: dispatch.id + '/' + line.lot,
            message: '拒收或少件缺口 ' + plantGap + ' 件尚无销毁或处置凭据'});
        }
      }
    }
  }
  for (const side of ['brand', 'plant'] as const) {
    const asserted = winddown.confirmations[side];
    if (!asserted) {
      items.push({code: 'stock-confirmation-missing', ref: side,
        message: side === 'brand' ? '委托方尚未确认未发货货品、剩余标签与处置数量' :
          '生产方尚未确认未发货货品、剩余标签与处置数量'});
    } else {
      const fields = ['unshipped', 'labels', 'returned', 'destroyed'] as const;
      const mismatched = fields.filter(field => asserted[field] !== totals[field]);
      if (mismatched.length) {
        items.push({code: 'assertion-difference', ref: side,
          message: '申报数量与台账余额不一致的字段：' + mismatched.join('、')});
      }
    }
  }
  for (const side of ['brand', 'plant'] as const) {
    const filing = view.find<TerminationFiling>('terminationFiling', filingKey(winddown.id, side));
    if (!filing) {
      items.push({code: 'termination-filing-missing', ref: side, message: '属地终止材料尚未提交'});
    } else if (filing.state === 'returned') {
      items.push({code: 'termination-filing-returned', ref: side, message: '终止材料被退回，须补正后重报'});
    } else if (filing.state === 'sent') {
      items.push({code: 'termination-filing-pending', ref: side, message: '属地尚未受理终止材料'});
    }
  }
  return items;
}

function canAccessDesk(actor: Actor, view: View, winddown: TerminationCase): void {
  if (actor.role === 'regulator') {
    const counties = [winddown.brand, winddown.plant].map(org => view.require<Party>('party', org).county);
    member(actor, ...counties);
    return;
  }
  role(actor, 'brand', 'plant', 'warehouse', 'lab');
  member(actor, winddown.brand, winddown.plant);
}

export function terminationDesk(view: View, actor: Actor, agreementId: string) {
  const winddown = view.find<TerminationCase>('termination', agreementId);
  if (!winddown) {
    fail('not_found', '该委托尚未办理终止，善后工作台未开启', 404);
  }
  canAccessDesk(actor, view, winddown);
  const agreement = view.require<Agreement>('agreement', winddown.agreement);
  const contract = view.require<AgreementVersion>('agreementVersion', winddown.agreementVersion);
  const lots = agreementLots(view, winddown).sort((left, right) =>
    left.producedAt.localeCompare(right.producedAt) || left.id.localeCompare(right.id));
  const lotIds = new Set(lots.map(lot => lot.id));
  const dispatches = view.all<Dispatch>('dispatch')
    .filter(dispatch => dispatch.lines.some(line => lotIds.has(line.lot)))
    .sort((left, right) => left.sealedAt.localeCompare(right.sealedAt) || left.id.localeCompare(right.id));
  const dispositions = view.all<TerminationDisposition>('terminationDisposition')
    .filter(item => item.termination === winddown.id)
    .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt) || left.id.localeCompare(right.id));
  const totals = ledgerTotals(view, lots);
  const openItems = winddown.state === 'settled' ? [] :
    deskOpenItems(view, winddown, lots, dispatches, totals);
  const filings = Object.fromEntries((['brand', 'plant'] as const).map(side =>
    [side, view.find<TerminationFiling>('terminationFiling', filingKey(winddown.id, side)) ?? null]));
  const confirmationView = (side: 'brand' | 'plant') => {
    const asserted = winddown.confirmations[side];
    return asserted ? {asserted, ledger: totals,
      differences: Object.fromEntries((['unshipped', 'labels', 'returned', 'destroyed'] as const)
        .map(field => [field, asserted[field] - totals[field]]))} : null;
  };
  return {
    winddown,
    agreement: {id: agreement.id, state: agreement.state, ended: agreement.ended, fingerprint: agreement.fingerprint},
    applicableVersion: {id: contract.id, issuedAt: contract.issuedAt, fingerprint: contract.fingerprint,
      product: contract.terms.product, validFrom: contract.terms.validFrom, validUntil: contract.terms.validUntil},
    blocked: ['open-lot', 'amend-agreement'],
    allowed: ['backfill-lot', 'confirm-winddown-stock', 'record-winddown-goods',
      'destroy-winddown-labels', 'file-termination-report', 'settle-termination'],
    lots: lots.map(lot => ({
      lot: lot.id, revision: lot.revision, produced: lot.produced, producedAt: lot.producedAt,
      bookedAt: lot.bookedAt, backfilled: Boolean(lot.backfilled), disposition: lot.disposition,
      agreementVersion: lot.agreementVersion,
      balances: {onHand: onHandUnits(view, lot), remainingLabels: remainingLabels(view, lot),
        shopReturns: lotDispositions(view, lot.id).filter(item => item.type === 'shop-return')
          .reduce((sum, item) => sum + item.units, 0),
        goodsDestroyed: lotDispositions(view, lot.id).filter(item => item.type === 'goods-destroyed')
          .reduce((sum, item) => sum + item.units, 0)},
      packagingProof: latestPackaging(view, lot)?.id ?? null,
      traceable: lot.disposition === 'released',
    })),
    dispatches: dispatches.map(dispatch => ({
      dispatch: dispatch.id, state: dispatch.state, docket: dispatch.docket,
      destination: dispatch.destination, sealedAt: dispatch.sealedAt,
      lines: dispatch.lines.filter(line => lotIds.has(line.lot)).map(line => ({
        lot: line.lot, qty: line.qty,
        received: lineReceipt(dispatch, line.lot)?.received ?? null,
        refused: lineReceipt(dispatch, line.lot)?.refused ?? null,
        short: lineReceipt(dispatch, line.lot)?.short ?? null,
        destinationOutstanding: destinationOutstanding(view, dispatch, line.lot),
        plantLineOutstanding: plantLineOutstanding(view, dispatch, line.lot),
      })),
    })),
    dispositions,
    confirmations: {brand: confirmationView('brand'), plant: confirmationView('plant')},
    filings,
    openItems,
    settled: winddown.state === 'settled',
    traceableLots: lots.filter(lot => lot.disposition === 'released').map(lot => lot.id),
  };
}

export function settleTermination(tx: Unit, body: Json): TerminationCase {
  role(tx.actor, 'brand', 'plant');
  const winddown = openCase(tx, id(body, 'termination'));
  member(tx.actor, winddown.brand, winddown.plant);
  tx.assertVersion(winddown, version(body));
  const lots = agreementLots(tx, winddown);
  const lotIds = new Set(lots.map(lot => lot.id));
  const dispatches = tx.all<Dispatch>('dispatch')
    .filter(dispatch => dispatch.lines.some(line => lotIds.has(line.lot)));
  const totals = ledgerTotals(tx, lots);
  const openItems = deskOpenItems(tx, winddown, lots, dispatches, totals);
  if (openItems.length) {
    fail('termination_open_items', '善后尚未结清：' + openItems.map(item => item.code).join('、'), 409);
  }
  const settlement = {at: tx.at, by: tx.actor.id, document: id(body, 'document')};
  const next = tx.change('termination', winddown, {state: 'settled', settlement});
  tx.audit({kind: 'termination.settled', subject: winddown.agreement, orgs: agreementParties(winddown),
    detail: {...settlement, totals}});
  return next;
}
