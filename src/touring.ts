import {createHash} from 'node:crypto';
import type {
  Actor, Audit, CaseRecord, Change, EquipmentKind, FitProfile, JsonObject, Result,
  TourBatch, TourFinding, TourFormPair, TourFormSheet, TourGear,
} from './contracts.js';
import {
  assertRole, choice, fail, instant, key, keys, object, text,
} from './contracts.js';
import {mismatch, profile} from './station.js';
import type {Pending, View} from './state.js';

const sheetKinds = ['original', 'correction'] as const;
const gearConditions = ['clear', 'damaged', 'unknown'] as const;

const tourRoles = {
  openBatch: ['intake', 'dispatch', 'supervisor'] as const,
  receiveForm: ['intake', 'dispatch', 'supervisor'] as const,
  receiveGear: ['dispatch', 'stock', 'supervisor'] as const,
  countGear: ['stock', 'supervisor'] as const,
  resolve: ['supervisor'] as const,
  reconcile: ['dispatch', 'stock', 'supervisor'] as const,
  settle: ['dispatch', 'supervisor'] as const,
};

function tourAudit(cx: {actor: Actor; now: string}, action: string, metadata: Audit['metadata']): Audit {
  return {action, actor: cx.actor.id, station: cx.actor.station, at: cx.now, metadata};
}

/** Reads the first present field from a list of accepted compatibility names. */
function pick(row: JsonObject, fields: readonly string[]): unknown {
  for (const field of fields) {
    const value = row[field];
    if (value !== undefined && value !== null) {
      return value;
    }
  }
  return undefined;
}

function keyFrom(row: JsonObject, fields: readonly string[]): string {
  const value = pick(row, fields);
  if (typeof value !== 'string') {
    return fail('invalid_field', 'Missing identifier: ' + fields[0], 400);
  }
  return key({id: value}, 'id');
}

function textFrom(row: JsonObject, fields: readonly string[], max = 500): string {
  const value = pick(row, fields);
  if (typeof value !== 'string') {
    return fail('invalid_field', 'Missing text: ' + fields[0], 400);
  }
  return text({value}, 'value', max);
}

function optionalTextFrom(row: JsonObject, fields: readonly string[], max = 500): string | undefined {
  const value = pick(row, fields);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    return fail('invalid_field', 'Invalid text in ' + fields[0], 400);
  }
  return text({value}, 'value', max);
}

function boolFrom(row: JsonObject, fields: readonly string[]): boolean {
  const value = pick(row, fields);
  if (typeof value !== 'boolean') {
    return fail('invalid_field', 'Invalid boolean in ' + fields[0], 400);
  }
  return value;
}

function instantFrom(row: JsonObject, fields: readonly string[]): string {
  const value = pick(row, fields);
  if (typeof value !== 'string') {
    return fail('invalid_field', 'Missing timestamp: ' + fields[0], 400);
  }
  return instant({at: value}, 'at');
}

function keyListFrom(row: JsonObject, fields: readonly string[], maximum: number): string[] {
  const value = pick(row, fields);
  if (value === undefined) {
    return [];
  }
  return keys({list: value}, 'list', maximum);
}

function optionalIntegerFrom(row: JsonObject, fields: readonly string[], min: number, max: number): number | undefined {
  const value = pick(row, fields);
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    return fail('invalid_field', 'Invalid number in ' + fields[0], 400);
  }
  return value;
}

const decisionSynonyms: Readonly<Record<string, TourFormPair['decision']>> = {
  accept: 'accept', accepted: 'accept', approve: 'accept', approved: 'accept',
  pass: 'accept', passed: 'accept', adopt: 'accept', adopted: 'accept',
  verify: 'accept', verified: 'accept', clear: 'accept', cleared: 'accept',
  reject: 'reject', rejected: 'reject', deny: 'reject', denied: 'reject',
  refuse: 'reject', refused: 'reject', decline: 'reject', declined: 'reject',
  uphold: 'uphold', confirm: 'uphold', confirmed: 'uphold', maintain: 'uphold',
  recheck: 'recheck', followup: 'recheck', 'follow-up': 'recheck',
  followupcheck: 'recheck', returncheck: 'recheck',
};

function normalizeDecision(value: unknown): TourFormPair['decision'] {
  if (typeof value !== 'string') {
    return fail('invalid_field', 'decision is required', 400);
  }
  const normalized = value.trim().toLowerCase().replace(/[\s_-]+/g, '');
  return decisionSynonyms[normalized] ??
    fail('invalid_field', 'Unsupported decision: ' + value, 400);
}

function stable(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : fail('invalid_payload', 'Unsupported number', 400);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stable).join(',') + ']';
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return '{' + Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right, 'en'))
      .map(([name, item]) => JSON.stringify(name) + ':' + stable(item))
      .join(',') + '}';
  }
  return fail('invalid_payload', 'Command contains an unsupported value', 400);
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex');
}

function batchAt(view: View, id: string, actor: Actor): TourBatch {
  const batch = view.batches.get(id);
  if (!batch || batch.station !== actor.station) {
    fail('not_found', 'Tour batch was not found at this station', 404);
  }
  return batch;
}

function pairAt(view: View, id: string, actor: Actor): TourFormPair {
  const pair = view.formPairs.get(id);
  if (!pair || pair.station !== actor.station) {
    fail('not_found', 'Tour fitting form was not found at this station', 404);
  }
  return pair;
}

function gearById(view: View, id: string, actor: Actor): TourGear {
  const gear = view.tourGear.get(id);
  if (!gear || gear.station !== actor.station) {
    fail('not_found', 'Tour equipment material was not found at this station', 404);
  }
  return gear;
}

function parseFacts(row: JsonObject): TourFormPair['sheets'][number]['facts'] {
  const caseId = keyFrom(row, ['caseId', 'case']);
  const specialist = keyFrom(row, ['specialist', 'specialistId', 'specialistName']);
  const fittedAt = instantFrom(row, ['fittedAt', 'fittingAt', 'fitAt', 'fittingTime', 'at']);
  const serial = textFrom(row, ['serial', 'serialNumber', 'assetSerial', 'equipmentSerial'], 72);
  const satisfactory = boolFrom(row, ['satisfactory', 'satisfied', 'successful', 'ok', 'passed']);
  const evidence = textFrom(row, ['evidence', 'report', 'details', 'detail', 'note', 'notes'], 500);
  let fitProfile: FitProfile | undefined;
  if (row.profile !== undefined) {
    fitProfile = profile(object(row.profile));
  } else if (row.measurements !== undefined) {
    fitProfile = profile(object(row.measurements));
  }
  return {caseId, specialist, fittedAt, serial, satisfactory, evidence, ...(fitProfile ? {profile: fitProfile} : {})};
}

function fittingOf(sheet: TourFormSheet, formId: string): CaseRecord['fitting'] {
  return {
    assessor: sheet.facts.specialist,
    at: sheet.facts.fittedAt,
    satisfactory: sheet.facts.satisfactory,
    evidence: sheet.facts.evidence,
    source: 'tour-form',
    tourFormId: formId,
  };
}

function findBatchGear(
  view: View,
  batch: TourBatch,
  query: {gearId?: string; assetId?: string; serial?: string},
): TourGear | undefined {
  if (query.gearId) {
    const gear = view.tourGear.get(query.gearId);
    if (gear && gear.batchId === batch.id) {
      return gear;
    }
  }
  const rows = [...view.tourGear.values()].filter(gear => gear.station === batch.station && gear.batchId === batch.id);
  if (query.assetId) {
    return rows.find(gear => gear.assetId === query.assetId);
  }
  if (query.serial) {
    return rows.find(gear => gear.serial === query.serial);
  }
  return undefined;
}

function findPairForGear(view: View, batch: TourBatch, gear: TourGear): TourFormPair | undefined {
  const pairs = [...view.formPairs.values()]
    .filter(pair => pair.station === batch.station && pair.batchId === batch.id)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.version - a.version);
  const terminal: readonly TourFormPair['status'][] = [
    'disposed-handover', 'disposed-reinspect', 'rejected', 'followup-confirmed', 'followup-recheck',
  ];
  if (gear.caseId) {
    const direct = pairs.find(pair => pair.caseId === gear.caseId && !terminal.includes(pair.status)) ??
      pairs.find(pair => pair.caseId === gear.caseId);
    if (direct) {
      return direct;
    }
  }
  const asset = view.assets.get(gear.assetId);
  if (asset?.caseId) {
    return pairs.find(pair => pair.caseId === asset.caseId) ?? pairs[0];
  }
  return pairs[0];
}

function pairLinkedGear(view: View, batch: TourBatch, pair: TourFormPair): TourGear | undefined {
  const candidates = [...view.tourGear.values()].filter(gear => gear.station === batch.station && gear.batchId === batch.id);
  const direct = candidates.find(gear => gear.caseId === pair.caseId);
  if (direct) {
    return direct;
  }
  const caseRecord = view.cases.get(pair.caseId);
  return caseRecord?.hold ? candidates.find(gear => gear.assetId === caseRecord.hold?.assetId) : undefined;
}

interface Analysis {
  readonly findings: TourFinding[];
  readonly basis?: TourFormSheet;
  readonly originalsMissing: boolean;
  readonly conflict: boolean;
  readonly postHandover: boolean;
}

/**
 * Pure fact check against the pre-departure authorization (the reservation's
 * appointment window, locked asset and specialist scope). Arrival order never
 * participates: the basis is the paper's highest declared revision.
 */
function analyzePair(view: View, batch: TourBatch, pair: TourFormPair): Analysis {
  const findings: TourFinding[] = [];
  const sheets = pair.sheets;
  const originals = sheets.filter(sheet => sheet.kind === 'original');
  const originalsMissing = originals.length === 0;
  if (originalsMissing) {
    findings.push({
      code: 'missing-original', severity: 'info',
      message: 'A correction arrived before its original form; held for pairing',
    });
  }

  const byRevision = new Map<number, TourFormSheet[]>();
  for (const sheet of sheets) {
    const group = byRevision.get(sheet.revision) ?? [];
    group.push(sheet);
    byRevision.set(sheet.revision, group);
  }
  for (const [revision, group] of byRevision) {
    const signatures = new Set(group.map(sheet => sheet.fingerprint));
    if (signatures.size > 1) {
      findings.push({
        code: 'duplicate-divergence', severity: 'block',
        message: 'Form number ' + pair.id + ' revision ' + revision +
          ' was handed in more than once with conflicting content',
        observed: group.map(sheet => sheet.sheetId).join(', '),
      });
    }
  }
  const caseIds = new Set(sheets.map(sheet => sheet.facts.caseId));
  if (caseIds.size > 1) {
    findings.push({
      code: 'case-mismatch', severity: 'block',
      message: 'Sheets carrying form number ' + pair.id + ' cite different applications',
      observed: [...caseIds].join(', '),
    });
  }

  const basis = [...sheets]
    .sort((left, right) => right.revision - left.revision ||
      left.receivedAt.localeCompare(right.receivedAt) || left.sheetId.localeCompare(right.sheetId))[0];

  let postHandover = false;
  const caseRecord = view.cases.get(pair.caseId);
  if (caseRecord && caseRecord.station === pair.station && basis) {
    const hold = caseRecord.hold;
    if (!hold) {
      findings.push({
        code: 'case-not-arranged', severity: 'block',
        message: 'The application has no pre-departure reservation authorizing this fitting',
      });
    } else {
      const asset = view.assets.get(hold.assetId);
      const slot = view.slots.get(hold.slotId);
      if (asset && slot) {
        const scope = batch.specialistScope.length > 0 ? batch.specialistScope : [slot.specialist];
        // Every delivered sheet is checked against the authorization; a conflicting
        // sibling sheet must surface even when the declared basis is another version.
        for (const sheet of sheets) {
          const facts = sheet.facts;
          const tag = {sheetId: sheet.sheetId};
          if (facts.serial !== asset.serial) {
            findings.push({
              ...tag, code: 'equipment-different', severity: 'block',
              message: 'A sheet records equipment different from the authorized asset',
              expected: asset.serial, observed: facts.serial,
            });
          }
          const registered = [...view.assets.values()].some(item =>
            item.station === pair.station && item.serial === facts.serial);
          if (!registered) {
            findings.push({
              ...tag, code: 'equipment-not-registered', severity: 'block',
              message: 'The equipment serial on a form sheet is not registered at this station',
              observed: facts.serial,
            });
          }
          if (facts.fittedAt < slot.startsAt || facts.fittedAt >= slot.endsAt) {
            findings.push({
              ...tag, code: 'window-outside', severity: 'block',
              message: 'A recorded fitting happened outside the authorized appointment window',
              expected: slot.startsAt + ' / ' + slot.endsAt, observed: facts.fittedAt,
            });
          }
          if (!scope.includes(facts.specialist)) {
            findings.push({
              ...tag, code: 'specialist-out-of-scope', severity: 'block',
              message: 'A recorded specialist is outside the departure scope',
              expected: scope.join(', '), observed: facts.specialist,
            });
          }
          if (facts.profile) {
            const issues = mismatch(asset, facts.profile);
            if (issues.length) {
              findings.push({
                ...tag, code: 'fit-scope', severity: 'block',
                message: 'Recorded adaptation parameters exceed the authorized equipment scope',
                observed: issues.join(', '),
              });
            }
          }
        }
        if (asset.withdrawal) {
          findings.push({
            code: 'withdrawal-open', severity: 'block',
            message: 'The authorized equipment is covered by an open withdrawal notice',
            expected: asset.withdrawal.code,
          });
        }
      }
    }

    const handedOver = Boolean(caseRecord.handover) &&
      (caseRecord.status === 'on-loan' || caseRecord.status === 'returning' || caseRecord.status === 'closed');
    if (handedOver) {
      const asset = hold ? view.assets.get(hold.assetId) : undefined;
      const recorded = caseRecord.fitting;
      const overturns =
        Boolean(sheets.some(sheet => sheet.kind === 'correction')) ||
        findings.some(finding => finding.severity === 'block') ||
        Boolean(asset && basis.facts.serial !== asset.serial) ||
        Boolean(recorded && basis.facts.fittedAt !== recorded.at) ||
        Boolean(recorded && basis.facts.satisfactory !== recorded.satisfactory);
      if (overturns) {
        postHandover = true;
        findings.push({
          code: 'follow-up-required', severity: 'block',
          message: 'A correction to an already handed-over application may overturn the original judgment; follow-up check required',
        });
      }
    }
  }

  return {
    findings, basis, originalsMissing,
    conflict: findings.some(finding => finding.severity === 'block'),
    postHandover,
  };
}

interface Plan {
  readonly pair: TourFormPair;
  readonly linked: Change[];
  readonly audits: Audit[];
}

function bumpGear(existing: TourGear | undefined, draft: TourGear | undefined, patch: Partial<TourGear>): TourGear | undefined {
  if (draft) {
    return {...draft, ...patch};
  }
  if (existing) {
    return {...existing, version: existing.version + 1, ...patch};
  }
  return undefined;
}

/**
 * Runs the disposition state machine for one paired form. The pair already
 * carries the newest sheet/decision and its persisted version; gearDraft is
 * the gear record produced by the current physical-material command (already
 * version-bumped). Returns the final pair plus one change per linked record.
 */
function evolve(
  view: View,
  cx: {actor: Actor; now: string},
  batch: TourBatch,
  pair: TourFormPair,
  gearDraft?: TourGear,
): Plan {
  const analysis = analyzePair(view, batch, pair);
  const audits: Audit[] = [];
  const linked: Change[] = [];
  // A supervisor adjudication is authoritative: once a version is accepted the
  // document-level facts are not re-flagged on later physical confirmations.
  const acceptedBasis = pair.decision === 'accept' && pair.basisSheetId
    ? pair.sheets.find(sheet => sheet.sheetId === pair.basisSheetId)
    : undefined;
  const findings: TourFinding[] = acceptedBasis ? [] : [...analysis.findings];
  const basis = acceptedBasis ?? analysis.basis;
  const committedGear = pairLinkedGear(view, batch, pair);
  const gear = gearDraft ?? committedGear;

  if (gear) {
    if (gear.status === 'counted-fail' || gear.countPassed === false) {
      findings.push({
        code: 'gear-count-failed', severity: 'block',
        message: 'The physical count did not pass; the equipment must be isolated',
        observed: gear.countNote,
      });
    }
    if (gear.condition === 'damaged') {
      findings.push({code: 'gear-damaged', severity: 'block', message: 'The returned equipment was recorded as damaged'});
    }
    if (gear.withdrawalCode) {
      findings.push({
        code: 'withdrawal-open', severity: 'block',
        message: 'The physical item overlaps withdrawal notice ' + gear.withdrawalCode,
        expected: gear.withdrawalCode,
      });
    }
  }
  const conflict = findings.some(finding => finding.severity === 'block');

  if (analysis.originalsMissing && !acceptedBasis) {
    return {pair: {...pair, status: 'waiting-pair', findings, updatedAt: cx.now}, linked, audits};
  }

  if (analysis.postHandover && !acceptedBasis) {
    audits.push(tourAudit(cx, 'tour-followup-opened', {
      caseId: pair.caseId, batchId: batch.id, formId: pair.id, reason: 'post-handover correction',
    }));
    return {
      pair: {
        ...pair, status: 'follow-up', findings,
        basisSheetId: basis?.sheetId ?? pair.basisSheetId, updatedAt: cx.now,
      },
      linked, audits,
    };
  }

  const caseRecord = view.cases.get(pair.caseId);

  if (conflict) {
    audits.push(tourAudit(cx, 'tour-review-opened', {
      caseId: pair.caseId, batchId: batch.id, formId: pair.id,
      reason: findings.filter(f => f.severity === 'block').map(f => f.code).join(','),
    }));
    if (caseRecord?.hold && (caseRecord.status === 'reserved' || caseRecord.status === 'fitting')) {
      linked.push({kind: 'case', value: {...caseRecord, version: caseRecord.version + 1, status: 'tour-review'}});
      const asset = view.assets.get(caseRecord.hold.assetId);
      if (asset && asset.status !== 'quarantine') {
        linked.push({kind: 'asset', value: {...asset, version: asset.version + 1, status: 'quarantine'}});
      }
    } else if (caseRecord?.status === 'tour-review' && caseRecord.hold) {
      const asset = view.assets.get(caseRecord.hold.assetId);
      if (asset && asset.status !== 'quarantine' && !asset.withdrawal) {
        linked.push({kind: 'asset', value: {...asset, version: asset.version + 1, status: 'quarantine'}});
      }
    }
    if (gear && ['returned', 'counted-pass', 'counted-fail', 'await-handover'].includes(gear.status)) {
      const quarantineReason: TourGear['quarantineReason'] =
        gear.status === 'counted-fail' || gear.countPassed === false ? 'count-failed'
          : gear.condition === 'damaged' ? 'damaged'
            : gear.withdrawalCode ? 'withdrawal' : 'review';
      const finalGear = bumpGear(committedGear, gearDraft, {
        status: 'quarantine', quarantineReason,
        dispositionAt: cx.now,
        dispositionNote: 'Isolated pending verification: ' +
          findings.filter(f => f.severity === 'block').map(f => f.code).join(','),
      });
      if (finalGear) {
        linked.push({kind: 'tourGear', value: finalGear});
        audits.push(tourAudit(cx, 'tour-gear-quarantined', {
          gearId: finalGear.id, caseId: pair.caseId, batchId: batch.id, formId: pair.id,
          reason: 'review',
        }));
      }
    }
    return {
      pair: {...pair, status: 'review', findings, basisSheetId: basis?.sheetId ?? pair.basisSheetId, updatedAt: cx.now},
      linked, audits,
    };
  }

  // Clean facts: the form version is accepted; wait for / apply joint confirmation.
  const gearReady = Boolean(gear && (gear.status === 'returned' || gear.status === 'counted-pass' ||
    gear.status === 'await-handover'));
  if (!gearReady || !caseRecord?.hold || !basis) {
    return {
      pair: {...pair, status: 'form-accepted', findings: [], basisSheetId: basis?.sheetId ?? pair.basisSheetId, updatedAt: cx.now},
      linked, audits,
    };
  }
  const preHandoverStage = caseRecord.status === 'reserved' || caseRecord.status === 'fitting' ||
    caseRecord.status === 'tour-review';
  if (!preHandoverStage) {
    // The application already moved past the tour fitting stage (e.g. handed over);
    // a late consistent sheet must never regress the case or its voucher.
    return {
      pair: {
        ...pair, status: 'review',
        findings: [...findings, {
          code: 'follow-up-required', severity: 'block',
          message: 'The application is already beyond fitting; the late material enters follow-up',
        }],
        basisSheetId: basis.sheetId, updatedAt: cx.now,
      },
      linked, audits,
    };
  }

  if (basis.facts.satisfactory) {
    const fitting = fittingOf(basis, pair.id);
    const nextCase: CaseRecord = {
      ...caseRecord, version: caseRecord.version + 1, status: 'fitting', fitting,
    };
    linked.push({kind: 'case', value: nextCase});
    const slot = view.slots.get(caseRecord.hold.slotId);
    if (slot && slot.status === 'held') {
      linked.push({kind: 'slot', value: {...slot, version: slot.version + 1, status: 'used'}});
    }
    const asset = view.assets.get(caseRecord.hold.assetId);
    if (asset && asset.status === 'quarantine') {
      linked.push({kind: 'asset', value: {...asset, version: asset.version + 1, status: 'held'}});
    }
    const finalGear = bumpGear(committedGear, gearDraft, {
      status: 'await-handover', quarantineReason: undefined, dispositionAt: cx.now,
      dispositionNote: 'Verified fitting accepted; kept for handover',
    });
    if (finalGear) {
      linked.push({kind: 'tourGear', value: finalGear});
    }
    audits.push(tourAudit(cx, 'fitting-registered', {
      caseId: pair.caseId, assetId: asset?.id, slotId: slot?.id, batchId: batch.id, formId: pair.id,
    }));
    audits.push(tourAudit(cx, 'tour-gear-dispositioned', {
      gearId: finalGear?.id, caseId: pair.caseId, assetId: asset?.id, batchId: batch.id, formId: pair.id,
      decision: 'await-handover',
    }));
    return {
      pair: {...pair, status: 'disposed-handover', findings: [], basisSheetId: basis.sheetId, updatedAt: cx.now},
      linked, audits,
    };
  }

  const fitting = fittingOf(basis, pair.id);
  linked.push({
    kind: 'case',
    value: {...caseRecord, version: caseRecord.version + 1, status: 'assessed', hold: undefined, fitting},
  });
  const slot = view.slots.get(caseRecord.hold.slotId);
  if (slot && slot.status === 'held') {
    linked.push({kind: 'slot', value: {...slot, version: slot.version + 1, status: 'used'}});
  }
  const asset = view.assets.get(caseRecord.hold.assetId);
  if (asset && asset.status !== 'inspection') {
    linked.push({
      kind: 'asset',
      value: {...asset, version: asset.version + 1, status: 'inspection', caseId: undefined, availableSince: undefined},
    });
  } else if (asset) {
    linked.push({kind: 'asset', value: {...asset, version: asset.version + 1, caseId: undefined}});
  }
  const finalGear = bumpGear(committedGear, gearDraft, {
    status: 'inspection', quarantineReason: undefined, dispositionAt: cx.now,
    dispositionNote: 'Unsatisfactory fitting; equipment sent for inspection before reassignment',
  });
  if (finalGear) {
    linked.push({kind: 'tourGear', value: finalGear});
  }
  audits.push(tourAudit(cx, 'fitting-registered', {
    caseId: pair.caseId, assetId: asset?.id, slotId: slot?.id, batchId: batch.id, formId: pair.id,
  }));
  audits.push(tourAudit(cx, 'tour-gear-dispositioned', {
    gearId: finalGear?.id, caseId: pair.caseId, assetId: asset?.id, batchId: batch.id, formId: pair.id,
    decision: 'reinspect',
  }));
  return {
    pair: {...pair, status: 'disposed-reinspect', findings: [], basisSheetId: basis.sheetId, updatedAt: cx.now},
    linked, audits,
  };
}

function pending(
  result: Result,
  changes: Change[],
  audits: Audit[],
): Pending {
  return {result, changes, audits};
}

export function openTourBatch(view: View, cx: {actor: Actor; now: string}, row: JsonObject): Pending {
  assertRole(cx.actor, ...tourRoles.openBatch);
  const id = keyFrom(row, ['id', 'batchId', 'tourBatchId', 'packageId']);
  if (view.batches.has(id)) {
    fail('duplicate_id', 'Tour batch identifier already exists');
  }
  const group = textFrom(row, ['group', 'groupName', 'teamGroup'], 72);
  const team = optionalTextFrom(row, ['team', 'teamName'], 100);
  const note = optionalTextFrom(row, ['note', 'remarks'], 500);
  const departedRaw = pick(row, ['departedAt', 'departureAt', 'departedTime']);
  const departedAt = typeof departedRaw === 'string' ? instant({at: departedRaw}, 'at') : undefined;
  if (departedAt && departedAt > cx.now) {
    fail('invalid_time', 'Departure time cannot be after receipt', 422);
  }
  const caseIds = keyListFrom(row, ['caseIds', 'cases', 'caseList'], 50);
  const cases = caseIds.map(caseId => {
    const item = view.cases.get(caseId);
    if (!item || item.station !== cx.actor.station) {
      fail('not_found', 'Case ' + caseId + ' was not found at this station', 404);
    }
    return item;
  });
  const declaredSpecialists = keyListFrom(row, ['specialists', 'specialistIds', 'scopeSpecialists'], 50);
  const specialistScope = declaredSpecialists.length
    ? [...new Set(declaredSpecialists)].sort()
    : [...new Set(cases.flatMap(item => {
        const slot = item.hold ? view.slots.get(item.hold.slotId) : undefined;
        return slot && slot.station === cx.actor.station ? [slot.specialist] : [];
      }))].sort();
  const extraAssetIds = keyListFrom(row, ['extraGearAssetIds', 'extraAssetIds', 'gearAssetIds'], 20);

  const batch: TourBatch = {
    id, station: cx.actor.station, group, ...(team ? {team} : {}), status: 'receiving',
    caseIds, specialistScope, ...(departedAt ? {departedAt} : {}), ...(note ? {note} : {}),
    version: 1, openedAt: cx.now, openedBy: cx.actor.id,
  };
  const changes: Change[] = [{kind: 'batch', value: batch}];
  let sequence = 0;
  const addGear = (assetId: string, serial: string, caseId?: string): void => {
    sequence += 1;
    const gear: TourGear = {
      id: id + '-gear-' + sequence, station: cx.actor.station, batchId: id, group,
      assetId, serial, ...(caseId ? {caseId} : {}), status: 'out', version: 1, registeredAt: cx.now,
    };
    changes.push({kind: 'tourGear', value: gear});
  };
  for (const item of cases) {
    if (item.hold) {
      const asset = view.assets.get(item.hold.assetId);
      if (asset && asset.station === cx.actor.station) {
        addGear(asset.id, asset.serial, item.id);
      }
    }
  }
  for (const assetId of extraAssetIds) {
    const asset = view.assets.get(assetId);
    if (!asset || asset.station !== cx.actor.station) {
      fail('not_found', 'Equipment ' + assetId + ' was not found at this station', 404);
    }
    addGear(asset.id, asset.serial);
  }
  return pending(
    {id: batch.id, version: 1, status: batch.status},
    changes,
    [tourAudit(cx, 'tour-batch-opened', {batchId: id, reason: group})],
  );
}

export function receiveTourForm(view: View, cx: {actor: Actor; now: string}, row: JsonObject): Pending {
  assertRole(cx.actor, ...tourRoles.receiveForm);
  const batch = batchAt(view, keyFrom(row, ['batchId', 'tourBatchId', 'packageId', 'batch']), cx.actor);
  if (batch.status === 'settled') {
    fail('batch_settled', 'The tour batch is already closed; reopen it or open a new batch', 409);
  }
  const formId = keyFrom(row, ['formId', 'formNo', 'sheetNo', 'originalFormId', 'id']);
  const previous = view.formPairs.get(formId);
  if (previous && previous.station !== cx.actor.station) {
    fail('not_found', 'Tour fitting form was not found at this station', 404);
  }
  if (previous && previous.batchId !== batch.id) {
    fail('form_batch_mismatch', 'Form number ' + formId + ' already belongs to batch ' + previous.batchId, 409);
  }
  const facts = parseFacts(row);
  const caseRecord = view.cases.get(facts.caseId);
  if (!caseRecord || caseRecord.station !== cx.actor.station) {
    fail('not_found', 'Case ' + facts.caseId + ' was not found at this station', 404);
  }
  const group = optionalTextFrom(row, ['group', 'groupName'], 72) ?? batch.group;
  if (group !== batch.group) {
    fail('group_mismatch', 'The form group does not match the group registered on the batch', 422);
  }
  const kindRaw = pick(row, ['kind', 'sheetKind', 'documentKind']);
  const kind = kindRaw === undefined ? 'original' : choice({kind: kindRaw}, 'kind', sheetKinds);
  const revision = optionalIntegerFrom(row, ['revision', 'sheetRevision', 'paperRevision'], 1, 999) ??
    (kind === 'original' ? 1 : (previous ? Math.max(...previous.sheets.map(sheet => sheet.revision)) + 1 : 2));
  const explicitSheetId = pick(row, ['sheetId', 'sheetReceiptId']);
  const sheetId = typeof explicitSheetId === 'string' ? key({id: explicitSheetId}, 'id')
    : formId + '-sheet-' + ((previous?.sheets.length ?? 0) + 1);
  if (previous?.sheets.some(sheet => sheet.sheetId === sheetId)) {
    fail('duplicate_id', 'That form sheet receipt identifier already exists');
  }
  const signature = fingerprint(facts);
  const priorExact = previous?.sheets.find(sheet =>
    sheet.fingerprint === signature && sheet.kind === kind && sheet.revision === revision);
  const sheetNote = optionalTextFrom(row, ['note', 'sheetNote', 'remarks'], 300);
  const sheet: TourFormSheet = {
    sheetId, kind, revision, receivedAt: cx.now, receivedBy: cx.actor.id, fingerprint: signature,
    facts, ...(priorExact ? {duplicate: true} : {}), ...(sheetNote ? {note: sheetNote} : {}),
  };
  const duplicates = [...(previous?.duplicates ?? [])];
  if (priorExact) {
    duplicates.push({sheetId, receivedAt: cx.now, receivedBy: cx.actor.id, sameAsSheetId: priorExact.sheetId});
  }
  const pairDraft: TourFormPair = previous
    ? {
        ...previous, version: previous.version + 1,
        sheets: [...previous.sheets, sheet], duplicates, updatedAt: cx.now,
      }
    : {
        id: formId, station: cx.actor.station, batchId: batch.id, group: batch.group,
        caseId: facts.caseId, version: 1, status: 'waiting-pair', sheets: [sheet], duplicates,
        findings: [], updatedAt: cx.now,
      };
  const plan = evolve(view, cx, batch, pairDraft);
  let classification: TourFormPair['classification'] = 'original';
  if (priorExact) {
    classification = 'duplicate';
  } else if (plan.pair.status === 'review' || plan.pair.status === 'follow-up') {
    classification = 'conflict';
  } else if (kind === 'correction') {
    classification = 'change';
  } else if (previous) {
    classification = previous.classification ?? 'supplement';
  }
  const finalPair: TourFormPair = {...plan.pair, classification};
  return pending(
    {id: finalPair.id, version: finalPair.version, status: finalPair.status},
    [{kind: 'formPair', value: finalPair}, ...plan.linked],
    [tourAudit(cx, 'tour-form-received', {caseId: facts.caseId, batchId: batch.id, formId}), ...plan.audits],
  );
}

interface GearCommandResult {
  pending: Pending;
  gearId: string;
  gearVersion: number;
  gearStatus: TourGear['status'];
}

function gearCommand(
  view: View,
  cx: {actor: Actor; now: string},
  row: JsonObject,
  mode: 'receive' | 'count',
): GearCommandResult {
  const batch = batchAt(view, keyFrom(row, ['batchId', 'tourBatchId', 'packageId', 'batch']), cx.actor);
  if (batch.status === 'settled') {
    fail('batch_settled', 'The tour batch is already closed', 409);
  }
  const gearIdRaw = pick(row, ['gearId', 'materialId']);
  const gearIdInput = typeof gearIdRaw === 'string' ? key({id: gearIdRaw}, 'id') : undefined;
  const assetIdRaw = pick(row, ['assetId', 'equipmentId']);
  const assetIdInput = typeof assetIdRaw === 'string' ? key({id: assetIdRaw}, 'id') : undefined;
  const serialInput = optionalTextFrom(row, ['serial', 'serialNumber', 'assetSerial', 'equipmentSerial'], 72);
  if (!gearIdInput && !assetIdInput && !serialInput) {
    fail('invalid_field', 'Provide gearId, assetId or serial for the physical material', 400);
  }
  let existing = findBatchGear(view, batch, {gearId: gearIdInput, assetId: assetIdInput, serial: serialInput});
  let asset = assetIdInput ? view.assets.get(assetIdInput) : undefined;
  if (!asset && serialInput) {
    asset = [...view.assets.values()].find(item => item.station === cx.actor.station && item.serial === serialInput);
  }
  if (asset && asset.station !== cx.actor.station) {
    fail('not_found', 'Equipment was not found at this station', 404);
  }
  if (!existing && gearIdInput) {
    existing = gearById(view, gearIdInput, cx.actor);
    if (existing.batchId !== batch.id) {
      fail('not_found', 'Tour equipment material is not part of this batch', 404);
    }
  }
  if (!existing && !asset) {
    fail('gear_not_registered', 'No batch material or registered equipment matches the physical item', 404);
  }
  const conditionRaw = pick(row, ['condition', 'gearCondition']);
  const condition = conditionRaw === undefined
    ? undefined
    : choice({condition: conditionRaw}, 'condition', gearConditions);
  const note = optionalTextFrom(row, ['note', 'remark', 'remarks'], 500);
  const countNote = optionalTextFrom(row, ['note', 'countNote', 'inspectionNote'], 500) ?? '';
  const passedRaw = pick(row, ['passed', 'countPassed', 'ok']);
  const passed = typeof passedRaw === 'boolean' ? passedRaw : false;
  const withdrawalCode = asset?.withdrawal?.code ?? existing?.withdrawalCode;

  let draft: TourGear;
  if (existing) {
    const expectedVersion = optionalIntegerFrom(row, ['gearVersion', 'version'], 1, Number.MAX_SAFE_INTEGER);
    if (expectedVersion !== undefined && expectedVersion !== existing.version) {
      fail('stale_version', 'Read the latest tour material before retrying');
    }
    draft = {
      ...existing, version: existing.version + 1,
      ...(mode === 'receive' ? {
        status: 'returned' as const, returnedAt: cx.now, returnedBy: cx.actor.id,
        condition: condition ?? existing.condition ?? 'unknown' as const,
      } : {
        status: passed ? 'counted-pass' as const : 'counted-fail' as const,
        countPassed: passed, countedAt: cx.now, countedBy: cx.actor.id,
        countNote,
        returnedAt: existing.returnedAt ?? cx.now,
        returnedBy: existing.returnedBy ?? cx.actor.id,
        condition: condition ?? existing.condition ?? (passed ? 'clear' as const : 'unknown' as const),
      }),
      ...(note ? {note} : {}),
      ...(withdrawalCode ? {withdrawalCode} : {}),
    };
  } else {
    const targetAsset = asset ?? fail('gear_not_registered', 'Equipment for the physical material was not found', 404);
    draft = {
      id: batch.id + '::' + targetAsset.id, station: cx.actor.station, batchId: batch.id, group: batch.group,
      assetId: targetAsset.id, serial: targetAsset.serial,
      ...(targetAsset.caseId ? {caseId: targetAsset.caseId} : {}),
      status: mode === 'receive' ? 'returned' : (passed ? 'counted-pass' : 'counted-fail'),
      version: 1, registeredAt: cx.now,
      returnedAt: cx.now, returnedBy: cx.actor.id,
      condition: mode === 'receive' ? (condition ?? 'unknown') : (condition ?? (passed ? 'clear' : 'unknown')),
      ...(mode === 'count' ? {
        countPassed: passed, countedAt: cx.now, countedBy: cx.actor.id, countNote,
      } : {}),
      ...(note ? {note} : {}),
      ...(withdrawalCode ? {withdrawalCode} : {}),
    };
  }

  const pair = findPairForGear(view, batch, draft);
  const action = mode === 'receive' ? 'tour-gear-returned' : 'tour-gear-counted';
  const primaryAudit = tourAudit(cx, action, {
    gearId: draft.id, assetId: draft.assetId, caseId: draft.caseId, batchId: batch.id,
    ...(mode === 'count' ? {reason: String(draft.countPassed)} : {}),
  });
  if (!pair) {
    return {
      pending: pending({id: draft.id, version: draft.version, status: draft.status},
        [{kind: 'tourGear', value: draft}], [primaryAudit]),
      gearId: draft.id, gearVersion: draft.version, gearStatus: draft.status,
    };
  }
  const plan = evolve(view, cx, batch, pair, draft);
  const finalizedGearChange = plan.linked.find((change): change is Extract<Change, {kind: 'tourGear'}> =>
    change.kind === 'tourGear' && change.value.id === draft.id);
  const gearFinal = finalizedGearChange?.value ?? draft;
  // The physical receipt re-evaluates the linked pair, so the pair aggregate
  // advances one version in this same commit.
  const nextPair: TourFormPair = {...plan.pair, version: pair.version + 1};
  const changes: Change[] = [{kind: 'formPair', value: nextPair}, ...plan.linked];
  if (!finalizedGearChange) {
    // The state machine had no further disposition for this material; the
    // command's own return/count update must still be committed exactly once.
    changes.push({kind: 'tourGear', value: draft});
  }
  return {
    pending: pending(
      {id: gearFinal.id, version: gearFinal.version, status: gearFinal.status},
      changes,
      [primaryAudit, ...plan.audits],
    ),
    gearId: gearFinal.id, gearVersion: gearFinal.version, gearStatus: gearFinal.status,
  };
}

export function receiveTourGear(view: View, cx: {actor: Actor; now: string}, row: JsonObject): Pending {
  assertRole(cx.actor, ...tourRoles.receiveGear);
  return gearCommand(view, cx, row, 'receive').pending;
}

export function countTourGear(view: View, cx: {actor: Actor; now: string}, row: JsonObject): Pending {
  assertRole(cx.actor, ...tourRoles.countGear);
  return gearCommand(view, cx, row, 'count').pending;
}

export function resolveTourReview(view: View, cx: {actor: Actor; now: string}, row: JsonObject): Pending {
  assertRole(cx.actor, ...tourRoles.resolve);
  const formId = keyFrom(row, ['formId', 'formNo', 'sheetNo', 'id']);
  const pair = pairAt(view, formId, cx.actor);
  const expectedVersion = optionalIntegerFrom(row, ['formVersion', 'pairVersion', 'version'], 1, Number.MAX_SAFE_INTEGER);
  if (expectedVersion !== undefined && expectedVersion !== pair.version) {
    fail('stale_version', 'Read the latest tour form before resolving the review');
  }
  const decision = normalizeDecision(pick(row, ['decision', 'verdict', 'resolution', 'outcome']));
  const note = optionalTextFrom(row, ['note', 'decisionNote', 'reason'], 500);
  const reviewed = {reviewedBy: cx.actor.id, reviewedAt: cx.now, ...(note ? {decisionNote: note} : {})};

  if (pair.status === 'follow-up') {
    if (decision !== 'uphold' && decision !== 'recheck') {
      fail('invalid_decision', 'A follow-up check is resolved with uphold or recheck', 422);
    }
    const finalPair: TourFormPair = {
      ...pair, version: pair.version + 1,
      status: decision === 'uphold' ? 'followup-confirmed' : 'followup-recheck',
      decision, ...reviewed, updatedAt: cx.now,
    };
    return pending(
      {id: finalPair.id, version: finalPair.version, status: finalPair.status},
      [{kind: 'formPair', value: finalPair}],
      [tourAudit(cx, 'tour-followup-resolved', {caseId: pair.caseId, formId, batchId: pair.batchId, decision, reason: note})],
    );
  }

  if (pair.status !== 'review') {
    fail('form_state', 'Only a form currently under review can be adjudicated; current status is ' + pair.status);
  }
  if (decision !== 'accept' && decision !== 'reject') {
    fail('invalid_decision', 'A review is resolved with accept or reject', 422);
  }

  const batch = batchAt(view, pair.batchId, cx.actor);
  const caseRecord = view.cases.get(pair.caseId);
  if (!caseRecord || caseRecord.station !== cx.actor.station) {
    fail('not_found', 'Case for the tour form was not found at this station', 404);
  }
  const gear = [...view.tourGear.values()]
    .filter(item => item.batchId === batch.id && (item.caseId === pair.caseId || item.assetId === caseRecord.hold?.assetId))
    .sort((a, b) => b.version - a.version)[0];

  if (decision === 'reject') {
    const changes: Change[] = [{
      kind: 'formPair',
      value: {
        ...pair, version: pair.version + 1, status: 'rejected', decision: 'reject',
        ...reviewed, findings: [], updatedAt: cx.now,
      } satisfies TourFormPair,
    }];
    const audits: Audit[] = [tourAudit(cx, 'tour-review-resolved', {
      caseId: pair.caseId, formId, batchId: batch.id, decision: 'reject', reason: note,
    })];
    if (caseRecord.hold) {
      const slot = view.slots.get(caseRecord.hold.slotId);
      const asset = view.assets.get(caseRecord.hold.assetId);
      changes.push({
        kind: 'case',
        value: {...caseRecord, version: caseRecord.version + 1, status: 'assessed', hold: undefined, fitting: undefined},
      });
      if (slot) {
        changes.push({
          kind: 'slot',
          value: {
            ...slot, version: slot.version + 1, caseId: undefined,
            status: cx.now >= slot.startsAt ? 'cancelled' : 'available',
          },
        });
      }
      if (asset) {
        changes.push({
          kind: 'asset',
          value: asset.withdrawal
            ? {...asset, version: asset.version + 1, status: 'maintenance', caseId: undefined}
            : {...asset, version: asset.version + 1, status: 'inspection', caseId: undefined, availableSince: undefined},
        });
      }
    }
    if (gear && gear.status !== 'inspection') {
      changes.push({
        kind: 'tourGear',
        value: {...gear, version: gear.version + 1, status: 'inspection', quarantineReason: undefined,
          dispositionAt: cx.now,
          dispositionNote: 'Review rejected; equipment routed to inspection'},
      });
    }
    return pending({id: formId, version: pair.version + 1, status: 'rejected'}, changes, audits);
  }

  // decision === 'accept': the supervisor verified the facts and adopts a version.
  const requestedRevision = optionalIntegerFrom(row, ['basisRevision', 'revision', 'basisVersion'], 1, 999);
  const basis = requestedRevision === undefined
    ? (pair.sheets.find(sheet => sheet.sheetId === pair.basisSheetId) ??
      [...pair.sheets].sort((a, b) => b.revision - a.revision || a.receivedAt.localeCompare(b.receivedAt))[0])
    : pair.sheets.find(sheet => sheet.revision === requestedRevision);
  if (!basis) {
    fail('basis_not_found', 'The requested form revision was not received for this form number', 404);
  }
  if (gear?.quarantineReason === 'count-failed' || gear?.quarantineReason === 'damaged' ||
    gear?.quarantineReason === 'withdrawal') {
    fail('gear_isolated', 'The physical item has a count, damage or withdrawal block; clear it before adopting the form', 409);
  }
  const authorizedAsset = caseRecord.hold ? view.assets.get(caseRecord.hold.assetId) : undefined;
  if (authorizedAsset?.withdrawal) {
    fail('withdrawal_open', 'Clear the open withdrawal notice and re-inspect the equipment before handover', 409);
  }
  const gearReady = Boolean(gear && (gear.status === 'returned' || gear.status === 'counted-pass' ||
    gear.status === 'await-handover' ||
    (gear.status === 'quarantine' && gear.quarantineReason === 'review')));
  const acceptedPair: TourFormPair = {
    ...pair, version: pair.version + 1, decision: 'accept', ...reviewed,
    basisSheetId: basis.sheetId, findings: [], updatedAt: cx.now,
  };
  if (!gearReady || !caseRecord.hold) {
    return pending(
      {id: formId, version: acceptedPair.version, status: 'form-accepted'},
      [{kind: 'formPair', value: {...acceptedPair, status: 'form-accepted'}}],
      [tourAudit(cx, 'tour-review-resolved', {caseId: pair.caseId, formId, batchId: batch.id, decision: 'accept', reason: note})],
    );
  }

  // Adopt the verified version through the same disposition branch as clean intake.
  const changes: Change[] = [{kind: 'formPair', value: acceptedPair}];
  const audits: Audit[] = [tourAudit(cx, 'tour-review-resolved', {
    caseId: pair.caseId, formId, batchId: batch.id, decision: 'accept', reason: note,
  })];
  const fitting = fittingOf(basis, formId);
  if (basis.facts.satisfactory) {
    changes.push({kind: 'case', value: {...caseRecord, version: caseRecord.version + 1, status: 'fitting', fitting}});
    const slot = view.slots.get(caseRecord.hold.slotId);
    if (slot && slot.status === 'held') {
      changes.push({kind: 'slot', value: {...slot, version: slot.version + 1, status: 'used'}});
    }
    if (authorizedAsset && authorizedAsset.status === 'quarantine') {
      changes.push({kind: 'asset', value: {...authorizedAsset, version: authorizedAsset.version + 1, status: 'held'}});
    }
    if (gear) {
      changes.push({kind: 'tourGear', value: {...gear, version: gear.version + 1, status: 'await-handover',
        quarantineReason: undefined, dispositionAt: cx.now, dispositionNote: 'Verified after review; kept for handover'}});
    }
    const finalPair: TourFormPair = {...acceptedPair, status: 'disposed-handover'};
    changes[0] = {kind: 'formPair', value: finalPair};
    audits.push(tourAudit(cx, 'fitting-registered', {caseId: pair.caseId, assetId: authorizedAsset?.id, slotId: caseRecord.hold.slotId, batchId: batch.id, formId}));
    return pending({id: formId, version: finalPair.version, status: finalPair.status}, changes, audits);
  }
  changes.push({
    kind: 'case',
    value: {...caseRecord, version: caseRecord.version + 1, status: 'assessed', hold: undefined, fitting},
  });
  const slot = view.slots.get(caseRecord.hold.slotId);
  if (slot && slot.status === 'held') {
    changes.push({kind: 'slot', value: {...slot, version: slot.version + 1, status: 'used'}});
  }
  if (authorizedAsset && authorizedAsset.status !== 'inspection') {
    changes.push({kind: 'asset', value: {...authorizedAsset, version: authorizedAsset.version + 1, status: 'inspection', caseId: undefined, availableSince: undefined}});
  }
  if (gear) {
    changes.push({kind: 'tourGear', value: {...gear, version: gear.version + 1, status: 'inspection',
      quarantineReason: undefined, dispositionAt: cx.now, dispositionNote: 'Verified unsatisfactory after review; sent for inspection'}});
  }
  const finalPair: TourFormPair = {...acceptedPair, status: 'disposed-reinspect'};
  changes[0] = {kind: 'formPair', value: finalPair};
  audits.push(tourAudit(cx, 'fitting-registered', {caseId: pair.caseId, assetId: authorizedAsset?.id, slotId: caseRecord.hold.slotId, batchId: batch.id, formId}));
  return pending({id: formId, version: finalPair.version, status: finalPair.status}, changes, audits);
}

export function reconcileTourBatch(view: View, cx: {actor: Actor; now: string}, row: JsonObject): Pending {
  assertRole(cx.actor, ...tourRoles.reconcile);
  const formIdRaw = pick(row, ['formId', 'formNo', 'id']);
  const formId = typeof formIdRaw === 'string' ? key({id: formIdRaw}, 'id') : undefined;
  let batchId: string | undefined;
  const batchIdRaw = pick(row, ['batchId', 'tourBatchId', 'packageId']);
  if (typeof batchIdRaw === 'string') {
    batchId = key({id: batchIdRaw}, 'id');
  }
  if (!batchId && formId) {
    const target = view.formPairs.get(formId);
    if (!target || target.station !== cx.actor.station) {
      fail('not_found', 'Tour fitting form was not found at this station', 404);
    }
    batchId = target.batchId;
  }
  if (!batchId) {
    fail('invalid_field', 'Provide batchId or formId', 400);
  }
  const batch = batchAt(view, batchId, cx.actor);
  const pairs = [...view.formPairs.values()].filter(pair =>
    pair.station === cx.actor.station && pair.batchId === batch.id &&
    (!formId || pair.id === formId));
  if (formId && pairs.length === 0) {
    fail('not_found', 'Tour fitting form was not found in this batch', 404);
  }
  const changes: Change[] = [];
  const audits: Audit[] = [];
  for (const pair of pairs) {
    if (['disposed-handover', 'disposed-reinspect', 'rejected', 'followup-confirmed', 'followup-recheck'].includes(pair.status)) {
      continue;
    }
    const plan = evolve(view, cx, batch, pair);
    const moved = plan.pair.status !== pair.status ||
      JSON.stringify(plan.pair.findings) !== JSON.stringify(pair.findings) ||
      plan.linked.length > 0;
    if (moved) {
      changes.push({kind: 'formPair', value: {...plan.pair, version: pair.version + 1}}, ...plan.linked);
      audits.push(...plan.audits);
    }
  }
  if (changes.length === 0) {
    fail('nothing_to_reconcile', 'Every material in the batch already has a disposition');
  }
  audits.unshift(tourAudit(cx, 'tour-batch-reconciled', {batchId: batch.id}));
  return pending({id: batch.id, version: batch.version, status: batch.status}, changes, audits);
}

export function settleTourBatch(view: View, cx: {actor: Actor; now: string}, row: JsonObject): Pending {
  assertRole(cx.actor, ...tourRoles.settle);
  const batch = batchAt(view, keyFrom(row, ['batchId', 'tourBatchId', 'packageId', 'id']), cx.actor);
  if (batch.status === 'settled') {
    fail('batch_settled', 'Tour batch is already settled');
  }
  const pairs = [...view.formPairs.values()].filter(pair => pair.batchId === batch.id);
  const openForms = pairs.filter(pair =>
    ['waiting-pair', 'form-accepted', 'review', 'follow-up'].includes(pair.status));
  const openGear = [...view.tourGear.values()].filter(gear =>
    gear.batchId === batch.id && ['out', 'returned'].includes(gear.status));
  if (openForms.length || openGear.length) {
    fail('batch_open_materials',
      'Cannot settle the batch while ' + openForms.length + ' form(s) and ' + openGear.length +
      ' physical item(s) still lack confirmation or disposition', 409);
  }
  const note = optionalTextFrom(row, ['note', 'reason'], 500);
  const settled: TourBatch = {
    ...batch, version: batch.version + 1, status: 'settled',
    settledAt: cx.now, settledBy: cx.actor.id, ...(note ? {note: batch.note ? batch.note + ' | ' + note : note} : {}),
  };
  return pending(
    {id: settled.id, version: settled.version, status: settled.status},
    [{kind: 'batch', value: settled}],
    [tourAudit(cx, 'tour-batch-settled', {batchId: batch.id, reason: note})],
  );
}

// ---------------------------------------------------------------------------
// Queries and work queues
// ---------------------------------------------------------------------------

export interface BatchSummary {
  readonly id: string;
  readonly group: string;
  readonly team?: string;
  readonly status: TourBatch['status'];
  readonly version: number;
  readonly openedAt: string;
  readonly caseIds: readonly string[];
  readonly specialistScope: readonly string[];
  readonly counts: {
    cases: number; forms: number; sheets: number; waitingPair: number; review: number;
    followUp: number; handover: number; reinspect: number; rejected: number;
    gearOut: number; gearReturned: number; gearQuarantine: number; gearHandover: number;
    gearInspection: number;
  };
}

function batchSummary(view: View, batch: TourBatch): BatchSummary {
  const pairs = [...view.formPairs.values()].filter(pair => pair.batchId === batch.id);
  const gears = [...view.tourGear.values()].filter(gear => gear.batchId === batch.id);
  const count = (statuses: readonly TourFormPair['status'][]): number =>
    pairs.filter(pair => statuses.includes(pair.status)).length;
  return {
    id: batch.id, group: batch.group, team: batch.team, status: batch.status, version: batch.version,
    openedAt: batch.openedAt, caseIds: batch.caseIds, specialistScope: batch.specialistScope,
    counts: {
      cases: batch.caseIds.length, forms: pairs.length,
      sheets: pairs.reduce((total, pair) => total + pair.sheets.length, 0),
      waitingPair: count(['waiting-pair']), review: count(['review']), followUp: count(['follow-up']),
      handover: count(['disposed-handover']), reinspect: count(['disposed-reinspect']),
      rejected: count(['rejected', 'followup-confirmed', 'followup-recheck']),
      gearOut: gears.filter(gear => gear.status === 'out').length,
      gearReturned: gears.filter(gear => gear.status === 'returned' || gear.status === 'counted-pass').length,
      gearQuarantine: gears.filter(gear => gear.status === 'quarantine' || gear.status === 'counted-fail').length,
      gearHandover: gears.filter(gear => gear.status === 'await-handover').length,
      gearInspection: gears.filter(gear => gear.status === 'inspection').length,
    },
  };
}

export function tourBatches(view: View, actor: Actor, group?: string): BatchSummary[] {
  return [...view.batches.values()]
    .filter(batch => batch.station === actor.station && (!group || batch.group === group))
    .sort((a, b) => a.openedAt.localeCompare(b.openedAt) || a.id.localeCompare(b.id))
    .map(batch => batchSummary(view, batch));
}

export interface ApplicationTodo {
  readonly formId: string;
  readonly batchId: string;
  readonly group: string;
  readonly caseId: string;
  readonly pairVersion: number;
  readonly status: TourFormPair['status'];
  readonly classification?: TourFormPair['classification'];
  readonly missing: readonly string[];
  readonly nextAction: string;
  readonly findings: readonly TourFinding[];
  readonly basisRevision?: number;
  readonly caseStatus?: CaseRecord['status'];
}

export interface GearTodo {
  readonly gearId: string;
  readonly batchId: string;
  readonly group: string;
  readonly assetId: string;
  readonly serial: string;
  readonly caseId?: string;
  readonly version: number;
  readonly status: TourGear['status'];
  readonly missing: readonly string[];
  readonly nextAction: string;
  readonly withdrawalCode?: string;
  readonly condition?: TourGear['condition'];
}

function applicationTodo(view: View, pair: TourFormPair): ApplicationTodo {
  const missing: string[] = [];
  let nextAction = 'none';
  const caseRecord = view.cases.get(pair.caseId);
  const gear = [...view.tourGear.values()].find(item =>
    item.batchId === pair.batchId && (item.caseId === pair.caseId ||
      (caseRecord?.hold && item.assetId === caseRecord.hold.assetId)));
  switch (pair.status) {
    case 'waiting-pair':
      missing.push('original-form');
      nextAction = 'pair-original-form';
      break;
    case 'form-accepted':
      if (!gear || gear.status === 'out') {
        missing.push('gear-return-confirmation');
        nextAction = 'confirm-gear-return';
      } else {
        nextAction = 'awaiting-disposition';
      }
      break;
    case 'review':
      missing.push('supervisor-verification');
      nextAction = 'resolve-tour-review';
      break;
    case 'follow-up':
      missing.push('follow-up-check');
      nextAction = 'resolve-follow-up';
      break;
    case 'disposed-handover':
      if (caseRecord?.status === 'fitting') {
        missing.push('handover');
        nextAction = 'handover';
      } else {
        nextAction = 'none';
      }
      break;
    case 'disposed-reinspect':
      nextAction = 'inspect-returned-equipment';
      break;
    case 'rejected':
      nextAction = 'reprocess-application';
      break;
    default:
      nextAction = 'none';
  }
  const basis = pair.sheets.find(sheet => sheet.sheetId === pair.basisSheetId) ??
    [...pair.sheets].sort((a, b) => b.revision - a.revision)[0];
  return {
    formId: pair.id, batchId: pair.batchId, group: pair.group, caseId: pair.caseId,
    pairVersion: pair.version, status: pair.status, classification: pair.classification,
    missing, nextAction, findings: pair.findings, basisRevision: basis?.revision,
    caseStatus: caseRecord?.status,
  };
}

function gearTodo(gear: TourGear): GearTodo {
  const missing: string[] = [];
  let nextAction = 'none';
  switch (gear.status) {
    case 'out':
      missing.push('return-confirmation');
      nextAction = 'receive-returned-gear';
      break;
    case 'returned':
      missing.push('count');
      nextAction = 'count-gear';
      break;
    case 'counted-pass':
      nextAction = 'joint-disposition';
      break;
    case 'counted-fail':
      missing.push('isolation');
      nextAction = 'quarantine-gear';
      break;
    case 'quarantine':
      nextAction = 'resolve-quarantine';
      break;
    case 'await-handover':
      nextAction = 'handover';
      break;
    case 'inspection':
      nextAction = 'inspect-equipment';
      break;
  }
  return {
    gearId: gear.id, batchId: gear.batchId, group: gear.group, assetId: gear.assetId,
    serial: gear.serial, caseId: gear.caseId, version: gear.version, status: gear.status,
    missing, nextAction, withdrawalCode: gear.withdrawalCode, condition: gear.condition,
  };
}

export interface TourDesk {
  readonly evaluatedAt: string;
  readonly sequence: number;
  readonly station: string;
  readonly batches: BatchSummary[];
  readonly applications: ApplicationTodo[];
  readonly gear: GearTodo[];
  readonly counts: {
    applicationsWaitingPair: number;
    applicationsInReview: number;
    followUps: number;
    awaitingHandover: number;
    gearAwaitingReturn: number;
    gearAwaitingCount: number;
    gearQuarantine: number;
  };
}

export function tourDesk(view: View, actor: Actor, at: string): TourDesk {
  const allPairs = [...view.formPairs.values()].filter(pair => pair.station === actor.station);
  const allGear = [...view.tourGear.values()].filter(gear => gear.station === actor.station);
  const batches = tourBatches(view, actor);
  let applications = allPairs.map(pair => applicationTodo(view, pair));
  let gear = allGear.map(gearTodo);
  if (actor.role === 'intake') {
    gear = [];
  } else if (actor.role === 'stock') {
    applications = applications.filter(todo =>
      ['review', 'form-accepted', 'disposed-reinspect'].includes(todo.status));
  } else if (actor.role === 'assessor') {
    applications = applications.filter(todo => {
      const item = view.cases.get(todo.caseId);
      const slot = item?.hold ? view.slots.get(item.hold.slotId) : undefined;
      return slot?.specialist === actor.id;
    });
    gear = [];
  }
  applications.sort((a, b) => a.formId.localeCompare(b.formId));
  gear.sort((a, b) => a.gearId.localeCompare(b.gearId));
  return {
    evaluatedAt: at, sequence: view.sequence, station: actor.station, batches, applications, gear,
    counts: {
      applicationsWaitingPair: allPairs.filter(p => p.status === 'waiting-pair').length,
      applicationsInReview: allPairs.filter(p => p.status === 'review').length,
      followUps: allPairs.filter(p => p.status === 'follow-up').length,
      awaitingHandover: allPairs.filter(p => p.status === 'disposed-handover' &&
        view.cases.get(p.caseId)?.status === 'fitting').length,
      gearAwaitingReturn: allGear.filter(g => g.status === 'out').length,
      gearAwaitingCount: allGear.filter(g => g.status === 'returned').length,
      gearQuarantine: allGear.filter(g => g.status === 'quarantine' || g.status === 'counted-fail').length,
    },
  };
}

export interface TourFormDetail extends TourFormPair {
  readonly caseStatus?: CaseRecord['status'];
  readonly authorization?: {
    readonly assetId: string;
    readonly serial: string;
    readonly slotId: string;
    readonly specialist: string;
    readonly startsAt: string;
    readonly endsAt: string;
    readonly expiresAt: string;
  };
}

export function tourFormLookup(view: View, actor: Actor, formId: string): TourFormDetail {
  const pair = pairAt(view, formId, actor);
  const caseRecord = view.cases.get(pair.caseId);
  let authorization: TourFormDetail['authorization'];
  if (caseRecord?.hold) {
    const asset = view.assets.get(caseRecord.hold.assetId);
    const slot = view.slots.get(caseRecord.hold.slotId);
    if (asset && slot) {
      authorization = {
        assetId: asset.id, serial: asset.serial, slotId: slot.id, specialist: slot.specialist,
        startsAt: slot.startsAt, endsAt: slot.endsAt, expiresAt: caseRecord.hold.expiresAt,
      };
    }
  }
  return {...pair, caseStatus: caseRecord?.status, authorization};
}

export interface TourBatchDetail {
  readonly sequence: number;
  readonly batch: TourBatch;
  readonly forms: TourFormDetail[];
  readonly gear: TourGear[];
  readonly timeline: Audit[];
  readonly summary: BatchSummary;
}

export function tourBatchDetail(view: View, actor: Actor, id: string): TourBatchDetail {
  const batch = batchAt(view, id, actor);
  const forms = [...view.formPairs.values()]
    .filter(pair => pair.batchId === batch.id)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(pair => tourFormLookup(view, actor, pair.id));
  const gear = [...view.tourGear.values()]
    .filter(item => item.batchId === batch.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  const timeline = view.audits
    .filter(event => event.station === actor.station && event.metadata.batchId === batch.id)
    .sort((a, b) => a.sequence - b.sequence);
  return {sequence: view.sequence, batch, forms, gear, timeline, summary: batchSummary(view, batch)};
}

export interface TourExceptions {
  readonly reviews: ApplicationTodo[];
  readonly followUps: ApplicationTodo[];
  readonly gearAwaitingReturn: GearTodo[];
  readonly gearQuarantine: GearTodo[];
}

export function tourExceptions(view: View, actor: Actor, at: string): TourExceptions {
  const desk = tourDesk(view, actor, at);
  return {
    reviews: desk.applications.filter(item => item.status === 'review'),
    followUps: desk.applications.filter(item => item.status === 'follow-up'),
    gearAwaitingReturn: desk.gear.filter(item => item.missing.includes('return-confirmation') || item.missing.includes('count')),
    gearQuarantine: desk.gear.filter(item => item.status === 'quarantine' || item.status === 'counted-fail'),
  };
}

export const tourCommands = {
  openTourBatch,
  receiveTourForm,
  receiveTourGear,
  countTourGear,
  resolveTourReview,
  reconcileTourBatch,
  settleTourBatch,
};

export type TourCommand = keyof typeof tourCommands;

export type {EquipmentKind};
