import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import type {Server} from 'node:http';
import type {StaffRole} from '../src/contracts.js';
import {StaffAccounts, stationServer} from '../src/http.js';
import {JournalStore} from '../src/state.js';

const EARLY = '2026-10-05T08:00:00.000Z';
const BACK = '2026-10-06T10:00:00.000Z';
const STARTS = '2026-10-05T09:00:00.000Z';
const ENDS = '2026-10-05T09:30:00.000Z';
const TARGET = '2026-10-05T12:00:00.000Z';
const DUE = '2026-10-15T12:00:00.000Z';
const FIT = '2026-10-05T09:10:00.000Z';
const profile = {kind: 'walker' as const, minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']};

async function api(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'tour-http-'));
  const store = new JournalStore(join(folder, 'desk.json'));
  let now = EARLY;
  const roles: StaffRole[] = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'];
  const people = [
    ...roles.map(role => ({id: role, role, station: 'east' as const, token: randomBytes(24).toString('hex')})),
    {id: 'west-intake', role: 'intake' as const, station: 'west' as const, token: randomBytes(24).toString('hex')},
  ];
  const server: Server = stationServer(store, new StaffAccounts(people), () => now);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
    store.close();
    await rm(folder, {recursive: true, force: true});
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  function tokenFor(id: string): string {
    const account = people.find(row => row.id === id);
    assert(account);
    return account.token;
  }
  async function command(roleId: string, name: string, data: Record<string, unknown>, expected = 200) {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {Authorization: 'Bearer ' + tokenFor(roleId), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'th-' + ++counter, ...data}),
    });
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    return value as Record<string, unknown>;
  }
  async function get(roleId: string | null, path: string, expected = 200) {
    const headers: Record<string, string> = {};
    if (roleId) {
      headers.Authorization = 'Bearer ' + tokenFor(roleId);
    }
    const response = await fetch(base + path, {headers});
    assert.equal(response.status, expected, path);
    return await response.json() as Record<string, any>;
  }
  async function reserveScenario() {
    await command('intake', 'openCase', {
      id: 'case-1', applicant: {reference: 'person-case-1', contactChannel: 'desk', district: 'river'},
      requestedKind: 'walker', priority: 'urgent', targetAt: TARGET,
    });
    await command('assessor', 'assess', {caseId: 'case-1', caseVersion: 1, profile, evidence: 'measured'});
    await command('stock', 'registerAsset', {
      id: 'asset-1', serial: 'serial-asset-1', kind: 'walker', widthMm: 500, loadKg: 190, features: ['brake'],
    });
    await command('stock', 'inspect', {assetId: 'asset-1', assetVersion: 1, passed: true, note: 'ok'});
    await command('supervisor', 'addSlot', {id: 'slot-1', specialist: 'assessor', kinds: ['walker'], startsAt: STARTS, endsAt: ENDS});
    await command('intake', 'reserve', {
      caseId: 'case-1', caseVersion: 2, assetId: 'asset-1', assetVersion: 2, slotId: 'slot-1', slotVersion: 1,
    });
    now = BACK;
  }
  return {command, get, reserveScenario, setNow: (value: string) => { now = value; }, view: () => store.read()};
}

test('tour batch intake, aliased form command and queries work over HTTP with station scoping', async t => {
  const d = await api(t);
  await d.reserveScenario();

  const anonymous = await d.get(null, '/tour/batches', 401);
  assert.equal((anonymous as {error: string}).error, 'unauthenticated');
  const west = await d.get('west-intake', '/tour/batches/batch-1', 404);
  assert.equal((west as {error: string}).error, 'not_found');

  const batch = await d.command('dispatch', 'openTourBatch', {
    id: 'batch-1', group: 'group-a', caseIds: ['case-1'], specialists: ['assessor', 'li'],
  });
  assert.equal(batch.status, 'receiving');

  // The alias acceptTourForm routes to the same handler as receiveTourForm.
  const form = await d.command('dispatch', 'acceptTourForm', {
    batchId: 'batch-1', formId: 'FORM-HTTP', caseId: 'case-1', specialist: 'li',
    fittedAt: FIT, serial: 'serial-asset-1', satisfactory: true, evidence: 'HTTP received sheet',
  });
  assert.equal(form.status, 'form-accepted');

  const batches = await d.get('supervisor', '/tour/batches');
  assert.equal(batches.items.length, 1);
  assert.equal(batches.items[0].id, 'batch-1');
  const detail = await d.get('supervisor', '/tour/batches/batch-1');
  assert.equal(detail.batch.id, 'batch-1');
  assert.equal(detail.forms.length, 1);
  assert.equal(detail.gear.length, 1);
  assert.ok(detail.timeline.some((event: {action: string}) => event.action === 'tour-batch-opened'));
  const formDetail = await d.get('dispatch', '/tour/forms/FORM-HTTP');
  assert.equal(formDetail.status, 'form-accepted');
  assert.equal(formDetail.authorization.serial, 'serial-asset-1');

  const desk = await d.get('supervisor', '/tour/desk');
  assert.equal(desk.counts.gearAwaitingReturn, 1);
  assert.equal(desk.applications[0].nextAction, 'confirm-gear-return');
  const deskAugmented = await d.get('intake', '/desk');
  assert.ok(deskAugmented.tour);
  assert.equal(deskAugmented.tour.batches.length, 1);

  const gear = await d.command('dispatch', 'receiveTourGear', {
    batchId: 'batch-1', serial: 'serial-asset-1', condition: 'clear',
  });
  assert.equal(gear.status, 'await-handover');
  const after = await d.get('dispatch', '/tour/forms/FORM-HTTP');
  assert.equal(after.status, 'disposed-handover');
  const caseDetail = await d.get('dispatch', '/cases/case-1');
  assert.equal(caseDetail.status, 'fitting');
  assert.equal(caseDetail.version, 4);

  const handed = await d.command('dispatch', 'handover', {
    caseId: 'case-1', caseVersion: 4, serial: 'serial-asset-1', dueAt: DUE, receipt: 'delivery-http-1',
  });
  assert.equal(handed.status, 'on-loan');
  const receipt = await d.get('dispatch', '/custody/receipts/delivery-http-1');
  assert.equal(receipt.kind, 'handover');
  assert.equal(receipt.caseStatus, 'on-loan');
});

test('HTTP tour review conflict returns the domain error and leaves the batch readable', async t => {
  const d = await api(t);
  await d.reserveScenario();
  await d.command('dispatch', 'openTourBatch', {id: 'batch-1', group: 'g', caseIds: ['case-1']});
  const conflict = await d.command('dispatch', 'receiveTourForm', {
    batchId: 'batch-1', formId: 'FORM-BAD', caseId: 'case-1', specialist: 'li',
    fittedAt: '2026-10-05T11:30:00.000Z', serial: 'serial-asset-1',
    satisfactory: true, evidence: 'Outside window',
  });
  assert.equal(conflict.status, 'review');
  const exceptions = await d.get('supervisor', '/exceptions');
  assert.equal(exceptions.tour.reviews.length, 1);
  const forbidden = await d.command('stock', 'resolveTourReview', {
    formId: 'FORM-BAD', decision: 'accept',
  }, 403);
  assert.equal(forbidden.error, 'forbidden');
  const resolved = await d.command('supervisor', 'resolveTourReview', {
    formId: 'FORM-BAD', decision: 'reject', note: 'Cannot verify',
  });
  assert.equal(resolved.status, 'rejected');
  const batch = await d.get('supervisor', '/tour/batches/batch-1');
  assert.equal(batch.forms[0].status, 'rejected');
});
