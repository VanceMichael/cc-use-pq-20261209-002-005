import { createHmac } from 'node:crypto';
import { decodeEnvelope, DeskFault, encodeEnvelope, Reader, sameDigest, token, Writer } from '../protocol/format.js';
import { METRICS, readingKey, type Metric } from '../protocol/survey.js';

/**
 * Disposition of one mandatory zone/metric on the transport permit.
 *
 * `within-tolerance` means the return reading stayed inside the loan tolerance and
 * no conservation exception was raised. `reviewed` means the comparison exceeded
 * tolerance, the exception was opened (hold) and the owning institution's
 * reviewer closed it with a recorded clearance. The permit carries the outcome
 * only: never the readings, deltas, tolerances or the review explanation.
 */
export type PermitDisposition = 'within-tolerance' | 'reviewed';

export interface PermitZone {
  zone: string;
  metric: Metric;
  disposition: PermitDisposition;
}

/**
 * The transport-counter credential. Every field is either identity/binding data
 * or a terminal disposition; the restricted measurement evidence lives only in
 * the museum handoff receipt and the original survey packets.
 *
 * `handoffId`/`handoffDigest` are populated when the permit is issued against
 * an already recorded handoff (the strongest twin binding). A permit issued
 * directly from the return decision before the handoff leaves `handoffId` empty
 * and the digest as 32 zero bytes; the shared survey/object/seal anchors still
 * pair it with the later handoff receipt.
 */
export interface TransportPermit {
  id: string;
  /** Id of the signed museum handoff receipt that records the completed return. */
  handoffId: string;
  objectId: string;
  /** Human-readable object label, so the counter can match the physical item. */
  objectLabel: string;
  from: string;
  to: string;
  surveyId: string;
  /** Physical seal identifier the counter must check on the sealed package. */
  seal: string;
  issuedAt: number;
  /** Release state: the permit is only sealed once every zone is disposed. */
  release: 'released';
  /** `clear` = no exception was raised; `reviewed` = an exception was closed. */
  basis: 'clear' | 'reviewed';
  /** SHA-256 fingerprint of the exact return survey envelope. */
  surveyFingerprint: string;
  /** SHA-256 of the exact handoff receipt bytes this permit is paired with. */
  handoffDigest: string;
  zones: PermitZone[];
}

export const UNBOUND_DIGEST = '0'.repeat(64);

const DISPOSITION_CODES: Record<PermitDisposition, number> = {
  'within-tolerance': 1,
  reviewed: 2,
};

function encodeIdentity(permit: TransportPermit): Buffer {
  const writer = new Writer();
  writer.byte(1);
  writer.string(token(permit.id, 'permit id'), 'permit id', 40);
  writer.string(permit.handoffId || '', 'handoff id', 40, true);
  for (const [label, value] of [
    ['object id', permit.objectId],
    ['sender', permit.from],
    ['receiver', permit.to],
    ['survey id', permit.surveyId],
    ['seal', permit.seal],
  ] as const) {
    writer.string(token(value, label), label, 40);
  }
  writer.string(permit.objectLabel, 'object label', 120);
  writer.time(permit.issuedAt);
  if (permit.release !== 'released') {
    throw new DeskFault('invalid', 'transport permit is not in the released state');
  }
  if (permit.basis !== 'clear' && permit.basis !== 'reviewed') {
    throw new DeskFault('invalid', 'transport permit release basis is invalid');
  }
  writer.byte(permit.basis === 'clear' ? 1 : 2);
  if (!/^[a-f0-9]{64}$/.test(permit.surveyFingerprint)) {
    throw new DeskFault('invalid', 'transport permit survey binding digest is invalid');
  }
  if (!/^[a-f0-9]{64}$/.test(permit.handoffDigest)) {
    throw new DeskFault('invalid', 'transport permit handoff binding digest is invalid');
  }
  writer.bytes(Buffer.from(permit.surveyFingerprint, 'hex'));
  writer.bytes(Buffer.from(permit.handoffDigest, 'hex'));
  return writer.finish();
}

function readIdentity(reader: Reader): Omit<TransportPermit, 'zones'> {
  if (reader.byte() !== 1) {
    throw new DeskFault('invalid', 'transport permit identity is missing');
  }
  const id = token(reader.string('permit id', 40), 'permit id');
  const handoffRaw = reader.string('handoff id', 40, true);
  const handoffId = handoffRaw ? token(handoffRaw, 'handoff id') : '';
  const objectId = token(reader.string('object id', 40), 'object id');
  const from = token(reader.string('sender', 40), 'sender');
  const to = token(reader.string('receiver', 40), 'receiver');
  const surveyId = token(reader.string('survey id', 40), 'survey id');
  const seal = token(reader.string('seal', 40), 'seal');
  const objectLabel = reader.string('object label', 120);
  const issuedAt = reader.time();
  const basisCode = reader.byte();
  if (basisCode !== 1 && basisCode !== 2) {
    throw new DeskFault('invalid', 'transport permit release basis is unsupported', reader.offset - 1);
  }
  const surveyFingerprint = reader.take(32).toString('hex');
  const handoffDigest = reader.take(32).toString('hex');
  reader.end();
  return {
    id, handoffId, objectId, objectLabel, from, to, surveyId, seal, issuedAt,
    release: 'released', basis: basisCode === 1 ? 'clear' : 'reviewed',
    surveyFingerprint, handoffDigest,
  };
}

function encodeZone(zone: PermitZone): Buffer {
  const writer = new Writer();
  writer.byte(2);
  writer.string(token(zone.zone, 'zone'), 'zone', 40);
  const metricIndex = METRICS.indexOf(zone.metric);
  if (metricIndex < 0) {
    throw new DeskFault('invalid', 'transport permit contains an unsupported metric');
  }
  writer.byte(metricIndex + 1);
  const disposition = DISPOSITION_CODES[zone.disposition];
  if (!disposition) {
    throw new DeskFault('invalid', 'transport permit contains an unsupported disposition');
  }
  writer.byte(disposition);
  return writer.finish();
}

function decodeZone(reader: Reader): PermitZone {
  if (reader.byte() !== 2) {
    throw new DeskFault('invalid', 'unexpected transport permit scope record');
  }
  const zone = token(reader.string('zone', 40), 'zone');
  const metric = METRICS[reader.byte() - 1];
  if (!metric) {
    throw new DeskFault('invalid', 'transport permit contains an unsupported metric');
  }
  const dispositionCode = reader.byte();
  const disposition = dispositionCode === 1
    ? 'within-tolerance'
    : dispositionCode === 2 ? 'reviewed' : undefined;
  if (!disposition) {
    throw new DeskFault('invalid', 'transport permit contains an unsupported disposition', reader.offset - 1);
  }
  reader.end();
  return { zone, metric, disposition };
}

function sign(key: Buffer, data: Buffer): Buffer {
  if (key.length !== 32) {
    throw new DeskFault('invalid', 'transport permit verification key must be 32 bytes');
  }
  return createHmac('sha256', key).update(data).digest();
}

function requireUniqueZones(zones: readonly PermitZone[]): void {
  if (!zones.length) {
    throw new DeskFault('invalid', 'transport permit is missing its disposition scope');
  }
  const keys = new Set(zones.map(row => readingKey(row.zone, row.metric)));
  if (zones.length !== keys.size) {
    throw new DeskFault('invalid', 'transport permit repeats a mandatory zone');
  }
}

export function sealPermit(permit: TransportPermit, key: Buffer): Buffer {
  requireUniqueZones(permit.zones);
  const data = encodeEnvelope('transport', [encodeIdentity(permit), ...permit.zones.map(encodeZone)]);
  return Buffer.concat([data, sign(key, data)]);
}

export function verifyPermit(bytes: Buffer, key: Buffer): TransportPermit {
  if (bytes.length < 32) {
    throw new DeskFault('invalid', 'transport permit signature is truncated');
  }
  const data = bytes.subarray(0, bytes.length - 32);
  const proof = bytes.subarray(data.length);
  const { records } = decodeEnvelope(data, 'transport');
  if (!sameDigest(proof, sign(key, data))) {
    throw new DeskFault('forbidden', 'transport permit signature could not be verified');
  }
  const [first, ...tail] = records;
  const zones = tail.map(decodeZone);
  requireUniqueZones(zones);
  return { ...readIdentity(first), zones };
}

/* Descriptive aliases matching the domain vocabulary used across the desk. */
export const sealTransportPermit = sealPermit;
export const verifyTransportPermit = verifyPermit;
export const sealTransportReceipt = sealPermit;
export const verifyTransportReceipt = verifyPermit;
export const sealTransport = sealPermit;
export const verifyTransport = verifyPermit;
