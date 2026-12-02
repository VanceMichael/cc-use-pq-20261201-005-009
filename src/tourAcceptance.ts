import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Actor, StaffRole} from './contracts.js';
import {tourBatchDetail, tourDesk} from './touring.js';
import {execute} from './station.js';
import {JournalStore} from './state.js';

const EARLY = '2026-10-05T08:00:00.000Z';
const START = '2026-10-05T09:00:00.000Z';
const END = '2026-10-05T09:30:00.000Z';
const TARGET = '2026-10-05T12:00:00.000Z';
const DUE = '2026-10-15T12:00:00.000Z';
const BACK = '2026-10-06T10:00:00.000Z';
const FIT = '2026-10-05T09:10:00.000Z';

interface Check {
  readonly name: string;
  readonly observed: string;
}

function actor(role: StaffRole, station = 'east', id = role): Actor {
  return {role, id, station};
}

function main(): void {
  const directory = mkdtempSync(join(tmpdir(), 'tour-accept-'));
  const journal = join(directory, 'station.json');
  const checks: Check[] = [];
  let now = EARLY;
  let requestId = 0;
  let store = new JournalStore(journal);
  const command = (role: StaffRole, action: string, data: Record<string, unknown>) =>
    execute(store, actor(role), now, action, {requestId: 'accept-' + ++requestId, ...data});
  try {
    command('intake', 'openCase', {
      id: 'tour-case', applicant: {reference: 'tour-person', contactChannel: 'team radio', district: 'north'},
      requestedKind: 'walker', priority: 'urgent', targetAt: TARGET,
    });
    command('assessor', 'assess', {
      caseId: 'tour-case', caseVersion: 1, evidence: 'Departure assessment',
      profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']},
    });
    command('stock', 'registerAsset', {
      id: 'tour-asset', serial: 'tour-serial-1', kind: 'walker', widthMm: 500, loadKg: 190, features: ['brake'],
    });
    command('stock', 'inspect', {assetId: 'tour-asset', assetVersion: 1, passed: true, note: 'Departure check'});
    command('supervisor', 'addSlot', {id: 'tour-slot', specialist: 'assessor', kinds: ['walker'], startsAt: START, endsAt: END});
    command('intake', 'reserve', {
      caseId: 'tour-case', caseVersion: 2, assetId: 'tour-asset', assetVersion: 2,
      slotId: 'tour-slot', slotVersion: 1,
    });

    now = BACK;
    command('dispatch', 'openTourBatch', {
      id: 'tour-batch', group: 'team-alpha', caseIds: ['tour-case'], specialists: ['assessor', 'field-li'],
      departedAt: '2026-10-05T07:00:00.000Z',
    });

    // A correction arrives before its original form and the process restarts
    // before pairing completes.
    const correctionInput = {
      batchId: 'tour-batch', formId: 'FORM-T1', kind: 'correction' as const, revision: 2,
      caseId: 'tour-case', specialist: 'field-li', fittedAt: FIT, serial: 'tour-serial-1',
      satisfactory: true, evidence: 'Corrected on site',
    };
    const correction = execute(store, actor('dispatch'), now, 'receiveTourForm',
      {requestId: 'accept-restart-1', ...correctionInput});
    assert.equal(correction.status, 'waiting-pair');
    const sequenceAtRestart = store.read().sequence;

    store.close();
    store = new JournalStore(journal);
    assert.equal(store.read().sequence, sequenceAtRestart);
    assert.equal(store.read().formPairs.get('FORM-T1')?.status, 'waiting-pair');
    const replay = execute(store, actor('dispatch'), now, 'receiveTourForm',
      {requestId: 'accept-restart-1', ...correctionInput});
    assert.deepEqual(replay, correction);
    assert.equal(store.read().sequence, sequenceAtRestart);
    checks.push({
      name: 'restart-pairing',
      observed: 'Correction-first pairing state and the command receipt survived reopening and replay',
    });

    // The original arrives after restart; the declared revision 2 remains the basis.
    command('dispatch', 'receiveTourForm', {
      batchId: 'tour-batch', formId: 'FORM-T1', kind: 'original', revision: 1,
      caseId: 'tour-case', specialist: 'field-li', fittedAt: FIT, serial: 'tour-serial-1',
      satisfactory: true, evidence: 'Original field sheet',
    });
    assert.equal(store.read().formPairs.get('FORM-T1')?.basisSheetId, 'FORM-T1-sheet-1');

    // Physical count completes the joint confirmation and the equipment stays for handover.
    const counted = command('stock', 'countTourGear', {
      batchId: 'tour-batch', serial: 'tour-serial-1', passed: true, note: 'Counted on return',
    });
    assert.equal(counted.status, 'await-handover');
    assert.equal(store.read().cases.get('tour-case')?.status, 'fitting');
    assert.equal(store.read().cases.get('tour-case')?.fitting?.evidence, 'Corrected on site');
    checks.push({
      name: 'disposition',
      observed: 'Paired versions were evaluated by declared revision, then the counted gear stayed awaiting handover',
    });

    const receipt = command('dispatch', 'handover', {
      caseId: 'tour-case', caseVersion: 4, serial: 'tour-serial-1', dueAt: DUE, receipt: 'tour-delivery-1',
    });
    assert.equal(receipt.status, 'on-loan');
    checks.push({name: 'handover', observed: 'The verified form version supported the station handover receipt'});

    // A late overturning correction after handover opens follow-up; voucher survives.
    const follow = command('dispatch', 'receiveTourForm', {
      batchId: 'tour-batch', formId: 'FORM-T1', kind: 'correction', revision: 3,
      caseId: 'tour-case', specialist: 'field-li', fittedAt: '2026-10-05T11:00:00.000Z',
      serial: 'tour-serial-1', satisfactory: false, evidence: 'Post-return defect report',
    });
    assert.equal(follow.status, 'follow-up');
    assert.equal(store.read().cases.get('tour-case')?.handover?.receipt, 'tour-delivery-1');
    const followVersion = store.read().formPairs.get('FORM-T1')?.version ?? 0;
    command('supervisor', 'resolveTourReview', {
      formId: 'FORM-T1', formVersion: followVersion, decision: 'uphold',
      note: 'Original handover verified against the preserved receipt',
    });
    assert.equal(store.read().formPairs.get('FORM-T1')?.status, 'followup-confirmed');
    checks.push({
      name: 'follow-up',
      observed: 'Post-handover correction entered follow-up; the original receipt remained queryable unchanged',
    });

    const desk = tourDesk(store.read(), actor('supervisor'), BACK);
    assert.equal(desk.counts.followUps, 0);
    const detail = tourBatchDetail(store.read(), actor('supervisor'), 'tour-batch');
    assert.equal(detail.forms[0]?.sheets.length, 3);
    assert.ok(detail.timeline.some(event => event.action === 'tour-batch-opened'));
    assert.ok(detail.timeline.some(event => event.action === 'tour-followup-opened'));
    assert.ok(detail.timeline.some(event => event.action === 'tour-followup-resolved'));

    process.stdout.write(JSON.stringify({checks}, null, 2) + '\n');
  } finally {
    store.close();
    rmSync(directory, {recursive: true, force: true});
  }
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
