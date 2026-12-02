import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {custodyDesk, receiptLookup} from '../src/custody.js';
import {candidatePlans} from '../src/planning.js';
import {
  tourBatchDetail, tourDesk, tourExceptions, tourFormLookup,
} from '../src/touring.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';

const EARLY = '2026-10-05T08:00:00.000Z';
const SLOT_START = '2026-10-05T09:00:00.000Z';
const SLOT_END = '2026-10-05T09:30:00.000Z';
const TARGET = '2026-10-05T12:00:00.000Z';
const DUE = '2026-10-15T12:00:00.000Z';
const BACK = '2026-10-06T10:00:00.000Z';
const FIT_OK = '2026-10-05T09:10:00.000Z';
const FIT_LATE = '2026-10-05T10:30:00.000Z';

const profile = {
  kind: 'walker' as const, minWidthMm: 450, maxWidthMm: 520, loadKg: 100,
  requiredFeatures: ['brake'],
};

function actor(role: StaffRole, station = 'east', id: string = role): Actor {
  return {role, id, station};
}

interface ReservationOptions {
  caseId?: string;
  assetId?: string;
  serial?: string;
  slotId?: string;
  specialist?: string;
  widthMm?: number;
  features?: string[];
  station?: string;
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'tour-test-'));
  const path = join(folder, 'journal.json');
  let store = new JournalStore(path);
  let counter = 0;
  let at = EARLY;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(role: StaffRole | Actor, action: string, input: Record<string, unknown>) {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, at, action, {requestId: 'tq-' + (++counter), ...input});
  }
  function raw(role: StaffRole | Actor, requestId: string, action: string, input: Record<string, unknown>) {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, at, action, {requestId, ...input});
  }
  function reserve(options: ReservationOptions = {}) {
    const {
      caseId = 'case-1', assetId = 'asset-1', serial = 'serial-asset-1',
      slotId = 'slot-1', specialist = 'assessor', widthMm = 500, features = ['brake'], station = 'east',
    } = options;
    const intake = actor('intake', station);
    const assessor = actor('assessor', station);
    const stock = actor('stock', station);
    const supervisor = actor('supervisor', station);
    command(intake, 'openCase', {
      id: caseId,
      applicant: {reference: 'person-' + caseId, contactChannel: 'desk', district: 'river'},
      requestedKind: 'walker', priority: 'urgent', targetAt: TARGET,
    });
    command(assessor, 'assess', {caseId, caseVersion: 1, profile, evidence: 'Measured before departure'});
    command(stock, 'registerAsset', {
      id: assetId, serial, kind: 'walker', widthMm, loadKg: 190, features,
    });
    command(stock, 'inspect', {assetId, assetVersion: 1, passed: true, note: 'Checked'});
    command(supervisor, 'addSlot', {id: slotId, specialist, kinds: ['walker'], startsAt: SLOT_START, endsAt: SLOT_END});
    command(intake, 'reserve', {
      caseId, caseVersion: 2, assetId, assetVersion: 2, slotId, slotVersion: 1,
    });
  }
  function openBatch(input: Record<string, unknown> = {}) {
    at = BACK;
    return command('dispatch', 'openTourBatch', {
      id: 'batch-1', group: 'group-a', caseIds: ['case-1'],
      specialists: ['assessor', 'li', 'wang'], ...input,
    });
  }
  function form(input: Record<string, unknown> = {}) {
    return command('dispatch', 'receiveTourForm', {
      batchId: 'batch-1', formId: 'FORM-1', kind: 'original', revision: 1,
      caseId: 'case-1', specialist: 'li', fittedAt: FIT_OK, serial: 'serial-asset-1',
      satisfactory: true, evidence: 'Field fitting accepted', ...input,
    });
  }
  function gearReturn(input: Record<string, unknown> = {}) {
    return command('dispatch', 'receiveTourGear', {batchId: 'batch-1', serial: 'serial-asset-1', condition: 'clear', ...input});
  }
  function gearCount(input: Record<string, unknown> = {}) {
    return command('stock', 'countTourGear', {batchId: 'batch-1', serial: 'serial-asset-1', passed: true, note: 'Counted intact', ...input});
  }
  return {
    get store() {
      return store;
    },
    path,
    view: () => store.read(),
    at: (value: string) => {
      at = value;
    },
    reopen: () => {
      store.close();
      store = new JournalStore(path);
    },
    command, raw, reserve, openBatch, form, gearReturn, gearCount,
  };
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status));
}

test('correction arriving first waits for pairing and the declared revision wins regardless of order', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  const correction = f.form({
    formId: 'FORM-001', kind: 'correction', revision: 2,
    fittedAt: FIT_OK, evidence: 'Corrected width acceptance',
  });
  assert.equal(correction.status, 'waiting-pair');
  let view = f.view();
  assert.equal(view.formPairs.get('FORM-001')?.status, 'waiting-pair');
  assert.equal(view.cases.get('case-1')?.status, 'reserved');
  assert.equal(view.cases.get('case-1')?.version, 3);

  const original = f.form({
    formId: 'FORM-001', kind: 'original', revision: 1, evidence: 'Original sheet',
  });
  assert.equal(original.status, 'form-accepted');
  view = f.view();
  const pair = view.formPairs.get('FORM-001');
  assert.equal(pair?.version, 2);
  // The correction declares revision 2 and is the effective basis even though it arrived first.
  assert.equal(pair?.basisSheetId, 'FORM-001-sheet-1');
  assert.equal(pair?.classification, 'change');
  assert.equal(view.cases.get('case-1')?.status, 'reserved');

  const returned = f.gearReturn();
  assert.equal(returned.status, 'await-handover');
  view = f.view();
  assert.equal(view.formPairs.get('FORM-001')?.status, 'disposed-handover');
  const item = view.cases.get('case-1');
  assert.equal(item?.status, 'fitting');
  assert.equal(item?.version, 4);
  assert.equal(item?.fitting?.source, 'tour-form');
  assert.equal(item?.fitting?.tourFormId, 'FORM-001');
  assert.equal(item?.fitting?.assessor, 'li');
  assert.equal(item?.fitting?.at, FIT_OK);
  assert.equal(item?.fitting?.evidence, 'Corrected width acceptance');
  assert.equal(view.assets.get('asset-1')?.status, 'held');
  assert.equal(view.slots.get('slot-1')?.status, 'used');
  assert.equal([...view.tourGear.values()][0]?.status, 'await-handover');

  const handed = f.command('dispatch', 'handover', {
    caseId: 'case-1', caseVersion: 4, serial: 'serial-asset-1', dueAt: DUE, receipt: 'delivery-tour-1',
  });
  assert.equal(handed.status, 'on-loan');
  const receipt = receiptLookup(f.view(), actor('dispatch'), 'delivery-tour-1');
  assert.equal(receipt.kind, 'handover');
  assert.equal(receipt.caseStatus, 'on-loan');
  const detail = tourBatchDetail(f.view(), actor('supervisor'), 'batch-1');
  assert.equal(detail.forms[0]?.sheets.length, 2);
  assert.deepEqual(detail.timeline.map(event => event.action), [
    'tour-batch-opened', 'tour-form-received', 'tour-form-received',
    'tour-gear-returned', 'fitting-registered', 'tour-gear-dispositioned',
  ]);
});

test('original first then correction still adopts the later declared version after the physical count', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  assert.equal(f.form({formId: 'FORM-002', evidence: 'Original first'}).status, 'form-accepted');
  assert.equal(f.form({
    formId: 'FORM-002', kind: 'correction', revision: 2, evidence: 'Correction second',
  }).status, 'form-accepted');
  const counted = f.gearCount({});
  assert.equal(counted.status, 'await-handover');
  const pair = f.view().formPairs.get('FORM-002');
  assert.equal(pair?.status, 'disposed-handover');
  assert.equal(pair?.basisSheetId, 'FORM-002-sheet-2');
  assert.equal(f.view().cases.get('case-1')?.fitting?.evidence, 'Correction second');
});

test('duplicate number with divergent content sends only that application to review and isolates its gear', t => {
  const f = fixture(t);
  f.reserve({caseId: 'case-1', assetId: 'asset-1', slotId: 'slot-1', specialist: 'assessor'});
  f.reserve({
    caseId: 'case-2', assetId: 'asset-2', serial: 'serial-asset-2',
    slotId: 'slot-2', specialist: 'assessor-2',
  });
  f.openBatch({caseIds: ['case-1', 'case-2'], specialists: ['assessor', 'assessor-2', 'li', 'wang']});

  f.form({formId: 'FORM-1', specialist: 'li', serial: 'serial-asset-1'});
  const clash = f.form({
    formId: 'FORM-1', id: 'sheet-clash', revision: 1, kind: 'original',
    fittedAt: FIT_LATE, evidence: 'Same number, different facts',
  });
  assert.equal(clash.status, 'review');
  const view = f.view();
  const pair = view.formPairs.get('FORM-1');
  assert.ok(pair?.findings.some(item => item.code === 'duplicate-divergence'));
  assert.ok(pair?.findings.some(item => item.code === 'window-outside'));
  assert.equal(view.cases.get('case-1')?.status, 'tour-review');
  assert.equal(view.cases.get('case-1')?.version, 4);
  assert.equal(view.assets.get('asset-1')?.status, 'quarantine');
  assert.equal(view.assets.get('asset-1')?.version, 4);
  assert.equal(view.slots.get('slot-1')?.status, 'held');
  assert.equal([...view.tourGear.values()].find(g => g.assetId === 'asset-1')?.status, 'out');

  // The second application in the same batch is processed independently.
  const ok = f.form({
    batchId: 'batch-1', formId: 'FORM-2', caseId: 'case-2', specialist: 'wang',
    serial: 'serial-asset-2', evidence: 'Clean second group sheet',
  });
  assert.equal(ok.status, 'form-accepted');
  const count2 = f.command('stock', 'countTourGear', {
    batchId: 'batch-1', serial: 'serial-asset-2', passed: true, note: 'Counted',
  });
  assert.equal(count2.status, 'await-handover');
  const after = f.view();
  assert.equal(after.cases.get('case-2')?.status, 'fitting');
  assert.equal(after.cases.get('case-2')?.version, 4);
  assert.equal(after.assets.get('asset-2')?.status, 'held');
  assert.equal(after.cases.get('case-1')?.status, 'tour-review');

  const desk = tourDesk(after, actor('supervisor'), BACK);
  const todo1 = desk.applications.find(item => item.formId === 'FORM-1');
  assert.equal(todo1?.status, 'review');
  assert.deepEqual(todo1?.missing, ['supervisor-verification']);
  const todo2 = desk.applications.find(item => item.formId === 'FORM-2');
  assert.equal(todo2?.nextAction, 'handover');
  assert.deepEqual(todo2?.missing, ['handover']);
  const exceptions = tourExceptions(after, actor('supervisor'), BACK);
  assert.deepEqual(exceptions.reviews.map(item => item.formId), ['FORM-1']);
  const detail = tourBatchDetail(after, actor('supervisor'), 'batch-1');
  assert.equal(detail.summary.counts.review, 1);
  assert.equal(detail.summary.counts.handover, 1);
  assert.equal(detail.summary.counts.forms, 2);
  assert.equal(detail.summary.counts.sheets, 3);
});

test('equipment differing from the authorization enters review; rejection routes it to inspection', t => {
  const f = fixture(t);
  f.reserve();
  // A second cleared asset exists but was not part of the reservation.
  f.command('stock', 'registerAsset', {
    id: 'asset-other', serial: 'serial-other', kind: 'walker', widthMm: 480,
    loadKg: 120, features: ['brake'],
  });
  f.command('stock', 'inspect', {assetId: 'asset-other', assetVersion: 1, passed: true, note: 'ok'});
  f.openBatch();
  const result = f.form({formId: 'FORM-MIX', serial: 'serial-other', evidence: 'Used a different walker'});
  assert.equal(result.status, 'review');
  const pair = f.view().formPairs.get('FORM-MIX');
  assert.ok(pair?.findings.some(item => item.code === 'equipment-different'));

  rejects(() => f.command('dispatch', 'resolveTourReview', {
    formId: 'FORM-MIX', formVersion: 1, decision: 'reject', note: 'Not the authorized device',
  }), 'forbidden', 403);

  const resolved = f.command('supervisor', 'resolveTourReview', {
    formId: 'FORM-MIX', formVersion: 1, decision: 'reject', note: 'Not the authorized device',
  });
  assert.equal(resolved.status, 'rejected');
  const view = f.view();
  assert.equal(view.formPairs.get('FORM-MIX')?.status, 'rejected');
  const item = view.cases.get('case-1');
  assert.equal(item?.status, 'assessed');
  assert.equal(item?.hold, undefined);
  assert.equal(view.assets.get('asset-1')?.status, 'inspection');
  assert.equal(view.assets.get('asset-1')?.caseId, undefined);
  assert.equal(view.slots.get('slot-1')?.status, 'cancelled');

  // Stock inspection releases the equipment back into the schedulable pool.
  const inspected = f.command('stock', 'inspect', {
    assetId: 'asset-1', assetVersion: 5, passed: true, note: 'Rechecked after review',
  });
  assert.equal(inspected.status, 'available');
  // The application is back at assessed; a later target and fresh slot let the
  // cleared equipment be scheduled again.
  f.command('intake', 'correctCase', {
    caseId: 'case-1', caseVersion: 5, targetAt: '2026-10-12T12:00:00.000Z',
    priority: 'urgent', contactChannel: 'desk', reason: 'Re-book after review cleared',
  });
  f.command('supervisor', 'addSlot', {
    id: 'slot-2', specialist: 'assessor', kinds: ['walker'],
    startsAt: '2026-10-12T09:00:00.000Z', endsAt: '2026-10-12T09:30:00.000Z',
  });
  const plans = candidatePlans(f.view(), actor('intake'), 'case-1', BACK, 10);
  assert.ok(plans.candidates.some(candidate => candidate.assetId === 'asset-1' && candidate.slotId === 'slot-2'));
});

test('an out-of-window form is verified by the supervisor and then completes handover', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  assert.equal(f.form({formId: 'FORM-LATE', fittedAt: FIT_LATE}).status, 'review');
  const resolved = f.command('supervisor', 'resolveTourReview', {
    formId: 'FORM-LATE', formVersion: 1, decision: 'accept',
    basisRevision: 1, note: 'Team log and site witness confirm the timing',
  });
  assert.equal(resolved.status, 'form-accepted');
  const pair = f.view().formPairs.get('FORM-LATE');
  assert.equal(pair?.decision, 'accept');
  assert.equal(pair?.basisSheetId, 'FORM-LATE-sheet-1');
  // The physical count arrives after adjudication; the accepted basis is not re-flagged.
  const counted = f.gearCount({});
  assert.equal(counted.status, 'await-handover');
  const view = f.view();
  assert.equal(view.formPairs.get('FORM-LATE')?.status, 'disposed-handover');
  assert.equal(view.cases.get('case-1')?.status, 'fitting');
  assert.equal(view.cases.get('case-1')?.version, 5);
  assert.equal(view.assets.get('asset-1')?.status, 'held');
  const handed = f.command('dispatch', 'handover', {
    caseId: 'case-1', caseVersion: 5, serial: 'serial-asset-1', dueAt: DUE, receipt: 'delivery-late',
  });
  assert.equal(handed.status, 'on-loan');
});

test('a correction after handover opens follow-up while the original voucher stays queryable', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  f.form({formId: 'FORM-ONLOAN'});
  f.gearReturn();
  f.command('dispatch', 'handover', {
    caseId: 'case-1', caseVersion: 4, serial: 'serial-asset-1', dueAt: DUE, receipt: 'delivery-keep',
  });
  const before = f.view();
  assert.equal(before.cases.get('case-1')?.status, 'on-loan');
  assert.equal(before.cases.get('case-1')?.handover?.receipt, 'delivery-keep');

  const follow = f.form({
    formId: 'FORM-ONLOAN', kind: 'correction', revision: 2, fittedAt: FIT_LATE,
    satisfactory: false, evidence: 'Later site report challenges the fit',
  });
  assert.equal(follow.status, 'follow-up');
  const view = f.view();
  const item = view.cases.get('case-1');
  // The handed-over record and its voucher are immutable.
  assert.equal(item?.status, 'on-loan');
  assert.equal(item?.version, 5);
  assert.equal(item?.handover?.receipt, 'delivery-keep');
  assert.equal(item?.fitting?.satisfactory, true);
  assert.equal(item?.fitting?.evidence, 'Field fitting accepted');
  assert.equal(view.assets.get('asset-1')?.status, 'on-loan');
  const lookup = receiptLookup(view, actor('dispatch'), 'delivery-keep');
  assert.equal(lookup.kind, 'handover');
  assert.equal(lookup.caseStatus, 'on-loan');
  const desk = tourDesk(view, actor('supervisor'), BACK);
  assert.equal(desk.counts.followUps, 1);
  assert.equal(desk.applications.find(a => a.formId === 'FORM-ONLOAN')?.nextAction, 'resolve-follow-up');
  const detail = tourFormLookup(view, actor('supervisor'), 'FORM-ONLOAN');
  assert.equal(detail.status, 'follow-up');
  assert.equal(detail.authorization?.serial, 'serial-asset-1');

  const upheld = f.command('supervisor', 'resolveTourReview', {
    formId: 'FORM-ONLOAN', formVersion: f.view().formPairs.get('FORM-ONLOAN')?.version,
    decision: 'uphold', note: 'Original handover stands',
  });
  assert.equal(upheld.status, 'followup-confirmed');
  assert.equal(f.view().cases.get('case-1')?.version, 5);
  const custody = custodyDesk(f.view(), actor('dispatch'), DUE);
  assert.equal(custody.items.some(row => row.handoverReceipt === 'delivery-keep'), true);
});

test('a follow-up marked for recheck keeps the loan visible to the normal return flow', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  f.form({formId: 'FORM-RECHECK'});
  f.gearReturn();
  f.command('dispatch', 'handover', {
    caseId: 'case-1', caseVersion: 4, serial: 'serial-asset-1', dueAt: DUE, receipt: 'delivery-rc',
  });
  f.form({formId: 'FORM-RECHECK', kind: 'correction', revision: 2, evidence: 'Needs return check'});
  const resolved = f.command('supervisor', 'resolveTourReview', {
    formId: 'FORM-RECHECK', formVersion: f.view().formPairs.get('FORM-RECHECK')?.version,
    decision: 'recheck', note: 'Ask team to bring it back',
  });
  assert.equal(resolved.status, 'followup-recheck');
  const returned = f.command('dispatch', 'acceptReturn', {
    caseId: 'case-1', caseVersion: 5, serial: 'serial-asset-1', receipt: 'return-rc', condition: 'unknown',
  });
  assert.equal(returned.status, 'returning');
});

test('physical count overlapping a withdrawal notice stays isolated and follows the clearance chain', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  f.form({formId: 'FORM-NOTICE'});
  const withdrawn = f.command('supervisor', 'withdrawAsset', {
    assetId: 'asset-1', assetVersion: 3, notice: 'NB-9', reason: 'Batch defect notice',
  });
  assert.equal(withdrawn.status, 'maintenance');
  const counted = f.gearCount({passed: true, note: 'Counted while notice open'});
  assert.equal(counted.status, 'quarantine');
  const view = f.view();
  const asset = view.assets.get('asset-1');
  assert.equal(asset?.status, 'maintenance');
  assert.equal(asset?.withdrawal?.code, 'NB-9');
  assert.equal(asset?.caseId, undefined);
  const gear = [...view.tourGear.values()].find(g => g.assetId === 'asset-1');
  assert.equal(gear?.status, 'quarantine');
  assert.equal(gear?.quarantineReason, 'withdrawal');
  assert.equal(gear?.withdrawalCode, 'NB-9');
  assert.equal(view.formPairs.get('FORM-NOTICE')?.status, 'review');

  f.command('supervisor', 'clearWithdrawal', {
    assetId: 'asset-1', assetVersion: 4, notice: 'NB-9', reason: 'Inspected known batch',
  });
  const inspected = f.command('stock', 'inspect', {assetId: 'asset-1', assetVersion: 5, passed: true, note: 'Released'});
  assert.equal(inspected.status, 'available');
});

test('an unsatisfactory field fitting sends equipment to inspection and it can be rescheduled', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  f.form({formId: 'FORM-FAIL', satisfactory: false, evidence: 'Brake did not hold'});
  // Form alone is accepted pending the physical confirmation.
  assert.equal(f.view().formPairs.get('FORM-FAIL')?.status, 'form-accepted');
  const counted = f.gearCount({passed: true, note: 'Returned'});
  assert.equal(counted.status, 'inspection');
  const view = f.view();
  assert.equal(view.formPairs.get('FORM-FAIL')?.status, 'disposed-reinspect');
  assert.equal(view.cases.get('case-1')?.status, 'assessed');
  assert.equal(view.cases.get('case-1')?.hold, undefined);
  assert.equal(view.cases.get('case-1')?.fitting?.satisfactory, false);
  assert.equal(view.assets.get('asset-1')?.status, 'inspection');
  assert.equal(view.slots.get('slot-1')?.status, 'used');
  f.command('stock', 'inspect', {assetId: 'asset-1', assetVersion: 4, passed: true, note: 'Adjusted and cleared'});
  assert.equal(f.view().assets.get('asset-1')?.status, 'available');
});

test('physical count may arrive before the forms and triggers disposition when the form lands', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  // Stock counts the returned equipment while no paper sheet has arrived yet.
  const counted = f.gearCount({note: 'Counted before paperwork'});
  assert.equal(counted.status, 'counted-pass');
  assert.equal(f.view().tourGear.get('batch-1-gear-1')?.status, 'counted-pass');
  const deskBefore = tourDesk(f.view(), actor('stock'), BACK);
  assert.equal(deskBefore.gear.find(g => g.gearId === 'batch-1-gear-1')?.nextAction, 'joint-disposition');
  // The valid form arrives later and the joint confirmation completes in one step.
  const received = f.form({formId: 'FORM-COUNT-FIRST', evidence: 'Paper arrives after count'});
  assert.equal(received.status, 'disposed-handover');
  const view = f.view();
  assert.equal(view.formPairs.get('FORM-COUNT-FIRST')?.status, 'disposed-handover');
  assert.equal(view.cases.get('case-1')?.status, 'fitting');
  assert.equal(view.cases.get('case-1')?.fitting?.evidence, 'Paper arrives after count');
  assert.equal(view.tourGear.get('batch-1-gear-1')?.status, 'await-handover');
});

test('an exact repeat delivery is classified duplicate and adds no competing basis', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  const input = {
    batchId: 'batch-1', formId: 'FORM-DUP', kind: 'original' as const, revision: 1,
    caseId: 'case-1', specialist: 'li', fittedAt: FIT_OK, serial: 'serial-asset-1',
    satisfactory: true, evidence: 'Same sheet content',
  };
  assert.equal(f.command('dispatch', 'receiveTourForm', input).status, 'form-accepted');
  const repeat = f.command('dispatch', 'receiveTourForm', {...input, id: 'sheet-repeat'});
  assert.equal(repeat.status, 'form-accepted');
  const pair = f.view().formPairs.get('FORM-DUP');
  assert.equal(pair?.classification, 'duplicate');
  assert.equal(pair?.sheets.length, 2);
  assert.equal(pair?.duplicates.length, 1);
  assert.equal(pair?.duplicates[0]?.sameAsSheetId, 'FORM-DUP-sheet-1');
  f.gearReturn({serial: 'serial-asset-1'});
  assert.equal(f.view().formPairs.get('FORM-DUP')?.status, 'disposed-handover');
});

test('role and station scoping are enforced on tour commands and queries', t => {
  const f = fixture(t);
  f.reserve();
  rejects(() => f.command('assessor', 'openTourBatch', {id: 'batch-x', group: 'g'}), 'forbidden', 403);
  f.openBatch();
  rejects(() => f.command('stock', 'receiveTourForm', {
    batchId: 'batch-1', formId: 'FORM-X', caseId: 'case-1', specialist: 'li',
    fittedAt: FIT_OK, serial: 'serial-asset-1', satisfactory: true, evidence: 'x',
  }), 'forbidden', 403);
  f.form({formId: 'FORM-SCOPE'});
  rejects(() => f.command('dispatch', 'resolveTourReview', {
    formId: 'FORM-SCOPE', decision: 'accept',
  }), 'forbidden', 403);
  // A west-station actor cannot see east batch or form records.
  rejects(() => tourBatchDetail(f.view(), actor('supervisor', 'west'), 'batch-1'), 'not_found', 404);
  rejects(() => tourFormLookup(f.view(), actor('intake', 'west'), 'FORM-SCOPE'), 'not_found', 404);
  const westDesk = tourDesk(f.view(), actor('supervisor', 'west'), BACK);
  assert.equal(westDesk.batches.length, 0);
  assert.equal(westDesk.applications.length, 0);
  // Bad identifiers and malformed facts are rejected without advancing the journal.
  const sequence = f.view().sequence;
  rejects(() => f.command('dispatch', 'openTourBatch', {id: 'batch-1', group: 'g'}), 'duplicate_id');
  rejects(() => f.command('dispatch', 'receiveTourForm', {
    batchId: 'batch-1', formId: 'BAD FORM', caseId: 'case-1', specialist: 'li',
    fittedAt: FIT_OK, serial: 'serial-asset-1', satisfactory: true, evidence: 'x',
  }), 'invalid_field', 400);
  assert.equal(f.view().sequence, sequence);
});

test('restarting reuses committed dispositions and replays the same command receipt', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  const input = {
    batchId: 'batch-1', formId: 'FORM-RESTART', kind: 'correction' as const, revision: 2,
    caseId: 'case-1', specialist: 'li', fittedAt: FIT_OK, serial: 'serial-asset-1',
    satisfactory: true, evidence: 'Correction before restart',
  };
  const first = f.raw('dispatch', 'req-restart-1', 'receiveTourForm', input);
  assert.equal(first.status, 'waiting-pair');
  const sequenceBefore = f.view().sequence;
  f.reopen();
  const restored = f.view();
  assert.equal(restored.sequence, sequenceBefore);
  assert.equal(restored.formPairs.get('FORM-RESTART')?.status, 'waiting-pair');
  assert.equal(restored.formPairs.get('FORM-RESTART')?.sheets[0]?.facts.evidence, 'Correction before restart');
  assert.equal(restored.batches.get('batch-1')?.group, 'group-a');
  // Same requestId + payload returns the original receipt and writes nothing.
  const replay = f.raw('dispatch', 'req-restart-1', 'receiveTourForm', input);
  assert.deepEqual(replay, first);
  assert.equal(f.view().sequence, sequenceBefore);
  // Continue receiving the remaining materials in the same batch.
  f.form({formId: 'FORM-RESTART', kind: 'original', revision: 1, evidence: 'Original after restart'});
  f.gearCount({passed: true, note: 'Counted after restart'});
  const view = f.view();
  assert.equal(view.formPairs.get('FORM-RESTART')?.status, 'disposed-handover');
  assert.equal(view.cases.get('case-1')?.status, 'fitting');
  assert.equal(view.cases.get('case-1')?.fitting?.evidence, 'Correction before restart');
  assert.equal([...view.tourGear.values()].find(g => g.assetId === 'asset-1')?.status, 'await-handover');
});

test('a conflicting correction after tour disposition re-opens review even though the slot is used', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  f.form({formId: 'FORM-REDISP'});
  f.gearCount({passed: true});
  assert.equal(f.view().formPairs.get('FORM-REDISP')?.status, 'disposed-handover');
  assert.equal(f.view().cases.get('case-1')?.status, 'fitting');
  assert.equal(f.view().slots.get('slot-1')?.status, 'used');

  const overturn = f.form({
    formId: 'FORM-REDISP', kind: 'correction', revision: 2, fittedAt: FIT_LATE,
    satisfactory: false, evidence: 'Re-check finds the fit wrong before delivery',
  });
  assert.equal(overturn.status, 'review');
  const view = f.view();
  assert.equal(view.cases.get('case-1')?.status, 'tour-review');
  assert.equal(view.assets.get('asset-1')?.status, 'quarantine');
  assert.equal(view.slots.get('slot-1')?.status, 'used');
  assert.equal([...view.tourGear.values()].find(g => g.assetId === 'asset-1')?.status, 'quarantine');

  const version = view.formPairs.get('FORM-REDISP')?.version ?? 0;
  const resolved = f.command('supervisor', 'resolveTourReview', {
    formId: 'FORM-REDISP', formVersion: version, decision: 'accept', basisRevision: 2,
    note: 'Team confirms the correction is the operative version',
  });
  assert.equal(resolved.status, 'disposed-reinspect');
  const after = f.view();
  assert.equal(after.cases.get('case-1')?.status, 'assessed');
  assert.equal(after.cases.get('case-1')?.fitting?.satisfactory, false);
  assert.equal(after.assets.get('asset-1')?.status, 'inspection');
});

test('settling a batch requires every material to be confirmed or dispositioned', t => {
  const f = fixture(t);
  f.reserve();
  f.openBatch();
  rejects(() => f.command('supervisor', 'settleTourBatch', {batchId: 'batch-1'}), 'batch_open_materials');
  f.form({formId: 'FORM-SETTLE'});
  f.gearReturn();
  assert.equal(f.command('supervisor', 'settleTourBatch', {batchId: 'batch-1'}).status, 'settled');
  rejects(() => f.form({formId: 'FORM-LATE'}), 'batch_settled');
});
