export const equipmentKinds = ['walker', 'wheelchair', 'bathing-chair'] as const;
export const staffRoles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
export type EquipmentKind = typeof equipmentKinds[number];
export type StaffRole = typeof staffRoles[number];
export type CaseStatus =
  | 'open'
  | 'assessed'
  | 'reserved'
  | 'fitting'
  | 'on-loan'
  | 'returning'
  | 'tour-review'
  | 'closed'
  | 'cancelled';
export type AssetStatus =
  | 'available'
  | 'held'
  | 'on-loan'
  | 'inspection'
  | 'maintenance'
  | 'quarantine'
  | 'retired';
export type SlotStatus = 'available' | 'held' | 'used' | 'cancelled';

export type TourBatchStatus = 'receiving' | 'settled';
export type TourSheetKind = 'original' | 'correction';
export type TourFormStatus =
  | 'waiting-pair'
  | 'form-accepted'
  | 'review'
  | 'follow-up'
  | 'disposed-handover'
  | 'disposed-reinspect'
  | 'rejected'
  | 'followup-confirmed'
  | 'followup-recheck';
export type TourGearStatus =
  | 'out'
  | 'returned'
  | 'counted-pass'
  | 'counted-fail'
  | 'await-handover'
  | 'inspection'
  | 'quarantine';
export type TourFindingSeverity = 'block' | 'info';
export type TourFindingCode =
  | 'missing-original'
  | 'duplicate-divergence'
  | 'duplicate-delivery'
  | 'case-mismatch'
  | 'case-not-arranged'
  | 'equipment-different'
  | 'equipment-not-registered'
  | 'window-outside'
  | 'specialist-out-of-scope'
  | 'fit-scope'
  | 'gear-count-failed'
  | 'gear-damaged'
  | 'withdrawal-open'
  | 'follow-up-required';

export interface TourFinding {
  readonly code: TourFindingCode;
  readonly message: string;
  readonly severity: TourFindingSeverity;
  readonly expected?: string;
  readonly observed?: string;
  readonly sheetId?: string;
}

export interface Actor {
  readonly id: string;
  readonly role: StaffRole;
  readonly station: string;
}

export interface Applicant {
  readonly reference: string;
  readonly contactChannel: string;
  readonly district: string;
}

export interface FitProfile {
  readonly kind: EquipmentKind;
  readonly minWidthMm: number;
  readonly maxWidthMm: number;
  readonly loadKg: number;
  readonly requiredFeatures: readonly string[];
}

export interface Assessment extends FitProfile {
  readonly at: string;
  readonly assessor: string;
  readonly revision: number;
  readonly evidence: string;
}

export interface Hold {
  readonly assetId: string;
  readonly slotId: string;
  readonly assessmentRevision: number;
  readonly expiresAt: string;
  readonly madeAt: string;
}

export interface Fitting {
  readonly assessor: string;
  readonly at: string;
  readonly satisfactory: boolean;
  readonly evidence: string;
  readonly source?: 'desk' | 'tour-form';
  readonly tourFormId?: string;
}

export interface Handover {
  readonly officer: string;
  readonly at: string;
  readonly dueAt: string;
  readonly receipt: string;
}

export interface ReturnReceipt {
  readonly at: string;
  readonly officer: string;
  readonly receipt: string;
  readonly condition: 'clear' | 'damaged' | 'unknown';
}

export interface Withdrawal {
  readonly code: string;
  readonly note: string;
  readonly issuedAt: string;
  readonly requestedBy: string;
}

export interface CaseRecord {
  readonly id: string;
  readonly applicant: Applicant;
  readonly station: string;
  readonly requestedKind: EquipmentKind;
  readonly openedAt: string;
  readonly targetAt: string;
  readonly priority: 'routine' | 'urgent';
  readonly status: CaseStatus;
  readonly version: number;
  readonly assessment?: Assessment;
  readonly hold?: Hold;
  readonly fitting?: Fitting;
  readonly handover?: Handover;
  readonly returnReceipt?: ReturnReceipt;
  readonly closedAt?: string;
  readonly closeReason?: string;
}

export interface Asset {
  readonly id: string;
  readonly station: string;
  readonly kind: EquipmentKind;
  readonly serial: string;
  readonly widthMm: number;
  readonly loadKg: number;
  readonly features: readonly string[];
  readonly version: number;
  readonly status: AssetStatus;
  readonly caseId?: string;
  readonly inspectedAt?: string;
  readonly inspectionNote?: string;
  readonly availableSince?: string;
  readonly withdrawal?: Withdrawal;
}

export interface Slot {
  readonly id: string;
  readonly station: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly specialist: string;
  readonly kinds: readonly EquipmentKind[];
  readonly version: number;
  readonly status: SlotStatus;
  readonly caseId?: string;
}

export interface EventMeta {
  readonly caseId?: string;
  readonly assetId?: string;
  readonly slotId?: string;
  readonly reason?: string;
  readonly batchId?: string;
  readonly formId?: string;
  readonly gearId?: string;
  readonly decision?: string;
}

export interface TourBatch {
  readonly id: string;
  readonly station: string;
  readonly group: string;
  readonly team?: string;
  readonly status: TourBatchStatus;
  readonly caseIds: readonly string[];
  readonly specialistScope: readonly string[];
  readonly departedAt?: string;
  readonly note?: string;
  readonly version: number;
  readonly openedAt: string;
  readonly openedBy: string;
  readonly settledAt?: string;
  readonly settledBy?: string;
}

export interface TourFormFacts {
  readonly caseId: string;
  readonly specialist: string;
  readonly fittedAt: string;
  readonly serial: string;
  readonly satisfactory: boolean;
  readonly evidence: string;
  readonly profile?: FitProfile;
}

export interface TourFormSheet {
  readonly sheetId: string;
  readonly kind: TourSheetKind;
  readonly revision: number;
  readonly receivedAt: string;
  readonly receivedBy: string;
  readonly fingerprint: string;
  readonly facts: TourFormFacts;
  readonly duplicate?: boolean;
  readonly note?: string;
}

export interface TourDuplicateDelivery {
  readonly sheetId: string;
  readonly receivedAt: string;
  readonly receivedBy: string;
  readonly sameAsSheetId: string;
}

export interface TourFormPair {
  readonly id: string;
  readonly station: string;
  readonly batchId: string;
  readonly group: string;
  readonly caseId: string;
  readonly version: number;
  readonly status: TourFormStatus;
  readonly sheets: readonly TourFormSheet[];
  readonly duplicates: readonly TourDuplicateDelivery[];
  readonly findings: readonly TourFinding[];
  readonly classification?: 'original' | 'supplement' | 'duplicate' | 'change' | 'conflict';
  readonly basisSheetId?: string;
  readonly decision?: 'accept' | 'reject' | 'uphold' | 'recheck';
  readonly decisionNote?: string;
  readonly reviewedBy?: string;
  readonly reviewedAt?: string;
  readonly updatedAt: string;
}

export interface TourGear {
  readonly id: string;
  readonly station: string;
  readonly batchId: string;
  readonly group: string;
  readonly assetId: string;
  readonly serial: string;
  readonly caseId?: string;
  readonly status: TourGearStatus;
  readonly version: number;
  readonly registeredAt: string;
  readonly returnedAt?: string;
  readonly returnedBy?: string;
  readonly condition?: 'clear' | 'damaged' | 'unknown';
  readonly countPassed?: boolean;
  readonly countedAt?: string;
  readonly countedBy?: string;
  readonly countNote?: string;
  readonly note?: string;
  readonly dispositionAt?: string;
  readonly dispositionNote?: string;
  readonly quarantineReason?: 'review' | 'count-failed' | 'damaged' | 'withdrawal';
  readonly withdrawalCode?: string;
}

export interface Audit {
  readonly action: string;
  readonly actor: string;
  readonly station: string;
  readonly at: string;
  readonly metadata: EventMeta;
}

export type Change =
  | {readonly kind: 'case'; readonly value: CaseRecord}
  | {readonly kind: 'asset'; readonly value: Asset}
  | {readonly kind: 'slot'; readonly value: Slot}
  | {readonly kind: 'batch'; readonly value: TourBatch}
  | {readonly kind: 'formPair'; readonly value: TourFormPair}
  | {readonly kind: 'tourGear'; readonly value: TourGear};

export interface ChangeSet {
  readonly changes: readonly Change[];
  readonly audits: readonly Audit[];
}

export interface Result {
  readonly id: string;
  readonly version: number;
  readonly status: string;
}

export interface CommandContext {
  readonly actor: Actor;
  readonly now: string;
}

export type JsonObject = Record<string, unknown>;

export class DeskError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 409,
  ) {
    super(message);
  }
}

export function fail(code: string, message: string, status = 409): never {
  throw new DeskError(code, message, status);
}

export function object(input: unknown): JsonObject {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return fail('invalid_body', 'Expected a JSON object', 400);
  }
  return input as JsonObject;
}

export function text(row: JsonObject, field: string, max = 200): string {
  const value = row[field];
  if (typeof value !== 'string' || value.trim() !== value || !value || value.length > max) {
    return fail('invalid_field', 'Invalid text in ' + field, 400);
  }
  if (/\p{Cc}/u.test(value)) {
    return fail('invalid_field', 'Control characters in ' + field, 400);
  }
  return value;
}

export function key(row: JsonObject, field: string): string {
  const value = text(row, field, 72);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value)) {
    return fail('invalid_field', 'Invalid identifier in ' + field, 400);
  }
  return value;
}

export function integer(row: JsonObject, field: string, min: number, max: number): number {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    return fail('invalid_field', 'Invalid number in ' + field, 400);
  }
  return value;
}

export function choice<const T extends string>(
  row: JsonObject,
  field: string,
  choices: readonly T[],
): T {
  const value = row[field];
  const match = choices.find(candidate => candidate === value);
  return match ?? fail('invalid_field', 'Unsupported value in ' + field, 400);
}

export function boolean(row: JsonObject, field: string): boolean {
  const value = row[field];
  if (typeof value !== 'boolean') {
    return fail('invalid_field', 'Invalid boolean in ' + field, 400);
  }
  return value;
}

export function keys(row: JsonObject, field: string, maximum = 20): string[] {
  const value = row[field];
  if (!Array.isArray(value) || value.length > maximum) {
    return fail('invalid_field', 'Invalid identifier list in ' + field, 400);
  }
  const result = value.map(item => key({item}, 'item'));
  if (new Set(result).size !== result.length) {
    return fail('invalid_field', 'Repeated identifier in ' + field, 400);
  }
  return result;
}

export function equipmentKind(row: JsonObject, field = 'kind'): EquipmentKind {
  return choice(row, field, equipmentKinds);
}

export function instant(row: JsonObject, field: string): string {
  const value = text(row, field, 28);
  const time = new Date(value);
  if (!Number.isFinite(time.getTime()) || time.toISOString() !== value) {
    return fail('invalid_field', 'Use a UTC ISO timestamp in ' + field, 400);
  }
  return value;
}

export function addMinutes(at: string, minutes: number): string {
  return new Date(Date.parse(at) + minutes * 60_000).toISOString();
}

export function assertRole(actor: Actor, ...roles: readonly StaffRole[]): void {
  if (!roles.includes(actor.role)) {
    fail('forbidden', 'This role cannot perform this operation', 403);
  }
}

export function assertStation(actor: Actor, station: string): void {
  if (actor.station !== station) {
    fail('not_found', 'Record does not exist at this station', 404);
  }
}

export function assertVersion(row: {version: number}, expected: number): void {
  if (row.version !== expected) {
    fail('stale_version', 'Read the latest record before retrying');
  }
}

export function assertFuture(date: string, now: string, field: string): void {
  if (date <= now) {
    fail('invalid_time', field + ' must be in the future', 422);
  }
}

export function present<T>(value: T | undefined, label: string): T {
  return value ?? fail('not_found', label + ' was not found', 404);
}
