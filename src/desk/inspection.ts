import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { HandoffReceipt } from '../custody/receipt.js';
import type { TransportPermit } from '../custody/permit.js';
import { UNBOUND_DIGEST } from '../custody/permit.js';
import { DeskFault, digest } from '../protocol/format.js';
import { readingKey, type DecodedSurvey } from '../protocol/survey.js';

export async function readOfflinePacket(path: string, budget: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const initial = await file.stat();
    if (!initial.isFile()) {
      throw new DeskFault('invalid', 'input must be a regular packet file');
    }
    if (initial.size > budget) {
      throw new DeskFault('too-large', 'offline packet exceeds the byte limit');
    }
    const data = Buffer.alloc(initial.size);
    let position = 0;
    while (position < data.length) {
      const result = await file.read(data, position, data.length - position, position);
      if (result.bytesRead === 0) {
        throw new DeskFault('conflict', 'packet changed while it was being read');
      }
      position += result.bytesRead;
    }
    const guard = Buffer.alloc(1);
    const remainder = await file.read(guard, 0, 1, position);
    const final = await file.stat();
    if (remainder.bytesRead || final.mtimeMs !== initial.mtimeMs || final.ctimeMs !== initial.ctimeMs) {
      throw new DeskFault('conflict', 'packet changed while it was being read');
    }
    return data;
  } finally {
    await file.close();
  }
}

interface AuditIssue {
  kind: 'phase' | 'object' | 'binding' | 'dates' | 'sender' | 'coverage' | 'delta';
  scope: string;
  detail: string;
}

export function explainReceipt(receipt: HandoffReceipt, arrival: DecodedSurvey, returned: DecodedSurvey) {
  const issues: AuditIssue[] = [];
  if (arrival.phase !== 'arrival' || returned.phase !== 'return') {
    issues.push({ kind: 'phase', scope: receipt.id, detail: 'the two packets do not record arrival and return' });
  }
  if (arrival.objectId !== receipt.objectId || returned.objectId !== receipt.objectId) {
    issues.push({ kind: 'object', scope: receipt.objectId, detail: 'both packets must describe the receipted object' });
  }
  if (receipt.surveyId !== returned.id || receipt.surveyFingerprint !== returned.fingerprint) {
    issues.push({ kind: 'binding', scope: receipt.surveyId, detail: 'return survey does not match signed identity' });
  }
  if (arrival.observedAt >= returned.observedAt || receipt.issuedAt < returned.observedAt) {
    issues.push({ kind: 'dates', scope: receipt.id, detail: 'arrival, return and receipt dates are out of sequence' });
  }
  if (returned.institution !== receipt.from || arrival.institution !== receipt.from) {
    issues.push({ kind: 'sender', scope: receipt.from, detail: 'sender differs from the original survey institution' });
  }
  const readings = (packet: DecodedSurvey) =>
    new Map(packet.readings.map(row => [readingKey(row.zone, row.metric), row.value]));
  const baseline = readings(arrival);
  const end = readings(returned);
  const claimed = new Map(receipt.entries.map(row => [readingKey(row.zone, row.metric), row.delta]));
  const keys = [...new Set([...baseline.keys(), ...end.keys(), ...claimed.keys()])].sort();
  for (const key of keys) {
    const before = baseline.get(key);
    const after = end.get(key);
    const delta = claimed.get(key);
    if (before === undefined || after === undefined || delta === undefined) {
      issues.push({ kind: 'coverage', scope: key, detail: 'measurement is absent from a packet or the receipt' });
    } else if (after - before !== delta) {
      issues.push({ kind: 'delta', scope: key, detail: 'signed delta differs from the supplied observations' });
    }
  }
  return { consistent: issues.length === 0, receipt: receipt.id, checkedMeasurements: keys.length, issues };
}

export interface PermitLinkIssue {
  kind: 'identity' | 'seal' | 'object' | 'parties' | 'survey' | 'binding' | 'coverage' | 'dates';
  scope: string;
  detail: string;
}

export interface PermitLinkResult {
  consistent: boolean;
  permit: string;
  handoff: string;
  released: boolean;
  basis: TransportPermit['basis'];
  checkedZones: number;
  issues: PermitLinkIssue[];
}

/**
 * Cross-check the transport permit against the museum handoff receipt (and,
 * optionally, the exact return survey packet). Both artifacts must already have
 * passed their keyed verification. The exact receipt byte digest is the anchor
 * that rejects an old credential spliced in place of the current one; the zone
 * key set proves the permit covers the complete disposition scope.
 */
export function explainPermitLink(
  permit: TransportPermit,
  receipt: HandoffReceipt,
  receiptBytes: Buffer,
  returned?: DecodedSurvey,
): PermitLinkResult {
  const issues: PermitLinkIssue[] = [];
  const push = (kind: PermitLinkIssue['kind'], scope: string, detail: string): void => {
    issues.push({ kind, scope, detail });
  };

  // A permit issued against a recorded handoff carries its id and the exact
  // receipt digest. A permit issued straight from the return decision leaves
  // these unbound and is paired through the shared survey/object/seal anchors.
  const bound = permit.handoffId !== '' && permit.handoffDigest !== UNBOUND_DIGEST;
  if (permit.handoffId !== '' && permit.handoffId !== receipt.id) {
    push('identity', permit.id, `permit is bound to handoff ${permit.handoffId} but the receipt is ${receipt.id}`);
  }
  if (permit.objectId !== receipt.objectId) {
    push('object', permit.objectId, 'permit and handoff receipt describe different objects');
  }
  if (permit.from !== receipt.from || permit.to !== receipt.to) {
    push('parties', permit.handoffId || permit.objectId, 'permit and handoff receipt name different custody parties');
  }
  if (permit.seal !== receipt.seal) {
    push('seal', permit.seal, 'permit seal differs from the sealed handoff record');
  }
  if (permit.surveyId !== receipt.surveyId ||
      permit.surveyFingerprint !== receipt.surveyFingerprint) {
    push('survey', permit.surveyId, 'permit is not bound to the signed return survey of the receipt');
  }
  if (bound) {
    const receiptDigest = digest(receiptBytes).toString('hex');
    if (permit.handoffDigest !== receiptDigest) {
      push('binding', permit.handoffId,
        'permit is bound to a different receipt byte stream; an old or spliced credential was supplied');
    }
    if (permit.issuedAt < receipt.issuedAt) {
      push('dates', permit.id, 'permit was issued before its handoff receipt');
    }
  }

  const permitZones = new Map(permit.zones.map(row => [readingKey(row.zone, row.metric), row]));
  const receiptEntries = new Map(receipt.entries.map(row => [readingKey(row.zone, row.metric), row]));
  const scopeKeys = [...new Set([...permitZones.keys(), ...receiptEntries.keys()])].sort();
  for (const key of scopeKeys) {
    const zone = permitZones.get(key);
    const entry = receiptEntries.get(key);
    if (!zone || !entry) {
      push('coverage', key, 'disposition scope and receipt measurement scope are not identical');
    } else if (zone.disposition !== 'within-tolerance' && zone.disposition !== 'reviewed') {
      push('coverage', key, 'zone has no terminal disposition');
    }
  }

  if (returned) {
    if (returned.phase !== 'return') {
      push('survey', returned.id, 'the supplied survey is not the return measurement');
    }
    if (returned.id !== permit.surveyId || returned.fingerprint !== permit.surveyFingerprint) {
      push('survey', returned.id, 'return survey does not match the permit binding');
    }
    if (returned.objectId !== permit.objectId) {
      push('object', returned.objectId, 'return survey describes a different object');
    }
    if (permit.issuedAt < returned.observedAt) {
      push('dates', permit.id, 'permit was issued before the return observation');
    }
    const observedKeys = new Set(returned.readings.map(row => readingKey(row.zone, row.metric)));
    for (const key of permitZones.keys()) {
      if (!observedKeys.has(key)) {
        push('coverage', key, 'return survey does not cover a mandatory permit zone');
      }
    }
  }

  return {
    consistent: issues.length === 0,
    permit: permit.id,
    handoff: receipt.id,
    released: permit.release === 'released',
    basis: permit.basis,
    checkedZones: permit.zones.length,
    issues,
  };
}
