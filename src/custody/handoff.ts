import { Conservation } from '../conservation/assessment.js';
import { DeskFault, digest, integer, token } from '../protocol/format.js';
import { Catalogue } from '../register/catalog.js';
import { CollectionDatabase } from '../register/database.js';
import { sealPermit, UNBOUND_DIGEST, type TransportPermit } from './permit.js';
import { sealReceipt, verifyReceipt } from './receipt.js';

export interface HandoffRequest {
  id: string;
  objectId: string;
  surveyId: string;
  from: string;
  to: string;
  issuedAt: number;
  seal: string;
}

export interface HandoffResult {
  receipt: Buffer;
  repeated: boolean;
}

export interface PermitRequest {
  id: string;
  issuedAt: number;
  /**
   * Preferred: bind the permit to an already recorded handoff (the completed
   * return). When omitted, the permit is issued directly from the latest
   * return decision for `objectId`; `surveyId` may pin that survey and `seal`
   * carries the physical seal identifier the counter will check. `from`/`to`
   * are accepted for handoff-shaped requests and validated against custody.
   */
  handoffId?: string;
  objectId?: string;
  surveyId?: string;
  seal?: string;
  from?: string;
  to?: string;
}

export interface PermitResult {
  permit: Buffer;
  repeated: boolean;
}

export class Custody {
  private readonly key: Buffer;

  constructor(
    private readonly db: CollectionDatabase,
    private readonly catalogue: Catalogue,
    private readonly conservation: Conservation,
    key: Buffer,
  ) {
    if (key.length !== 32) {
      throw new DeskFault('invalid', 'handoff signing key must be 32 bytes');
    }
    this.key = Buffer.from(key);
  }

  issue(request: HandoffRequest): HandoffResult {
    for (const [label, value] of [
      ['handoff id', request.id], ['object id', request.objectId], ['survey id', request.surveyId],
      ['sender', request.from], ['receiver', request.to], ['seal', request.seal],
    ] as const) {
      token(value, label);
    }
    integer(request.issuedAt, 'handoff time', 0, 8_640_000_000_000_000);
    const requestHash = digest(JSON.stringify([
      request.id, request.objectId, request.surveyId, request.from, request.to, request.issuedAt, request.seal,
    ])).toString('hex');
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT request_sha,receipt FROM handoffs WHERE id=?').get(request.id);
      if (old) {
        if (old.request_sha !== requestHash || !(old.receipt instanceof Uint8Array)) {
          throw new DeskFault('conflict', 'handoff id already identifies a different receipt');
        }
        return { receipt: Buffer.from(old.receipt), repeated: true };
      }
      const loan = this.catalogue.loan(request.objectId);
      if (loan.status !== 'held') {
        throw new DeskFault('conflict', 'object is outside the handoff stage');
      }
      this.catalogue.requireOpen(request.from);
      this.catalogue.requireOpen(request.to);
      if (loan.custodian !== request.from || loan.owner !== request.to) {
        throw new DeskFault('forbidden', 'handoff participants do not match custody and ownership');
      }
      const latest = this.db.query.prepare(`SELECT id, observed_at, fingerprint FROM surveys
        WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1`).get(loan.id);
      if (!latest || latest.id !== request.surveyId) {
        throw new DeskFault('conflict', 'handoff must use the latest return survey');
      }
      const assessment = this.conservation.get(request.surveyId);
      if (assessment.state === 'hold') {
        throw new DeskFault('conflict', 'outstanding conservation review blocks handoff');
      }
      const earliest = Math.max(Number(latest.observed_at), assessment.clearance?.decidedAt ?? 0);
      if (request.issuedAt < earliest || request.issuedAt > loan.dueAt) {
        throw new DeskFault('conflict', 'handoff is outside the authorized time window');
      }
      const receipt = sealReceipt({
        ...request,
        surveyFingerprint: String(latest.fingerprint),
        clearedBy: assessment.clearance?.reviewer ?? '',
        entries: assessment.comparisons.map(({ zone, metric, delta }) => ({ zone, metric, delta })),
      }, this.key);
      this.db.query.prepare('INSERT INTO handoffs VALUES(?,?,?,?,?,?)')
        .run(request.id, requestHash, loan.id, request.surveyId, request.issuedAt, receipt);
      this.db.query.prepare("UPDATE objects SET status='returned',custodian=? WHERE id=?")
        .run(request.to, loan.id);
      this.db.log(loan.id, 'handoff-issued', request.id, request.issuedAt);
      return { receipt, repeated: false };
    });
  }

  receipt(id: string): Buffer {
    token(id, 'handoff id');
    const row = this.db.query.prepare('SELECT receipt FROM handoffs WHERE id=?').get(id);
    if (!row || !(row.receipt instanceof Uint8Array)) {
      throw new DeskFault('missing', 'handoff not found');
    }
    return Buffer.from(row.receipt);
  }

  /**
   * Issue the privacy-minimized transport permit for the current return
   * decision. The permit carries only identity/seal/release state and one
   * terminal disposition per mandatory zone; the detailed readings and the
   * review reason remain in the museum handoff receipt and survey packets.
   *
   * Two request shapes are accepted:
   *  - { id, handoffId, issuedAt } binds the permit to a recorded handoff and
   *    embeds the exact receipt digest (the strongest twin anchor);
   *  - { id, objectId, surveyId?, seal, issuedAt } issues directly from the
   *    latest return decision, enforcing the same open-exception gate. If the
   *    object already has a handoff, the permit is bound to that receipt.
   */
  issuePermit(request: PermitRequest): PermitResult {
    token(request.id, 'permit id');
    integer(request.issuedAt, 'permit time', 0, 8_640_000_000_000_000);
    const requestHash = digest(JSON.stringify([
      request.id, request.issuedAt, request.handoffId ?? null,
      request.objectId ?? null, request.surveyId ?? null, request.seal ?? null,
    ])).toString('hex');
    return this.db.write(() => {
      const old = this.db.query.prepare('SELECT request_sha,permit FROM transport_permits WHERE id=?')
        .get(request.id) as { request_sha?: string; permit?: Uint8Array } | undefined;
      if (old) {
        if (old.request_sha !== requestHash || !(old.permit instanceof Uint8Array)) {
          throw new DeskFault('conflict', 'permit id already identifies a different transport permit');
        }
        return { permit: Buffer.from(old.permit), repeated: true };
      }
      const context = this.resolvePermitContext(request);
      if (context.handoffId) {
        const occupied = this.db.query.prepare(
          'SELECT id FROM transport_permits WHERE handoff_id=?',
        ).get(context.handoffId);
        if (occupied) {
          throw new DeskFault('conflict', 'handoff already has a transport permit');
        }
      }
      const assessment = this.conservation.get(context.surveyId);
      if (assessment.state === 'hold') {
        throw new DeskFault('conflict',
          'outstanding conservation review blocks transport permit; the exception must be closed before release');
      }
      const earliest = Math.max(
        context.surveyObservedAt,
        assessment.clearance?.decidedAt ?? 0,
        context.handoffAt ?? 0,
      );
      if (request.issuedAt < earliest || request.issuedAt > context.dueAt) {
        throw new DeskFault('conflict', 'transport permit is outside the authorized release window');
      }
      const zones: TransportPermit['zones'] = assessment.comparisons.map(row => ({
        zone: row.zone,
        metric: row.metric,
        disposition: assessment.state === 'reviewed' && row.requiresReview
          ? 'reviewed' as const
          : 'within-tolerance' as const,
      }));
      const permit: TransportPermit = {
        id: request.id,
        handoffId: context.handoffId,
        objectId: context.objectId,
        objectLabel: context.objectLabel,
        from: context.from,
        to: context.to,
        surveyId: context.surveyId,
        seal: context.seal,
        issuedAt: request.issuedAt,
        release: 'released',
        basis: assessment.state === 'reviewed' ? 'reviewed' : 'clear',
        surveyFingerprint: context.surveyFingerprint,
        handoffDigest: context.handoffDigest,
        zones,
      };
      const bytes = sealPermit(permit, this.key);
      this.db.query.prepare('INSERT INTO transport_permits VALUES(?,?,?,?,?,?,?)')
        .run(request.id, requestHash, context.handoffId || null, context.objectId,
          context.surveyId, request.issuedAt, bytes);
      this.db.log(context.objectId, 'transport-permit-issued', request.id, request.issuedAt);
      return { permit: bytes, repeated: false };
    });
  }

  private resolvePermitContext(request: PermitRequest): {
    objectId: string;
    surveyId: string;
    surveyFingerprint: string;
    surveyObservedAt: number;
    objectLabel: string;
    dueAt: number;
    from: string;
    to: string;
    seal: string;
    handoffId: string;
    handoffDigest: string;
    handoffAt?: number;
  } {
    if (request.handoffId) {
      token(request.handoffId, 'handoff id');
      const link = this.db.query.prepare(`SELECT h.id AS handoff_id, h.survey_id AS survey_id,
          h.issued_at AS handoff_at, h.receipt AS receipt, o.label AS object_label, o.due_at AS due_at
        FROM handoffs h JOIN objects o ON o.id = h.object_id WHERE h.id=?`).get(request.handoffId) as
        | { handoff_id: string; survey_id: string; handoff_at: number; receipt: Uint8Array;
            object_label: string; due_at: number }
        | undefined;
      if (!link || !(link.receipt instanceof Uint8Array)) {
        throw new DeskFault('missing', 'handoff not found; a transport permit requires a completed return');
      }
      const receiptBytes = Buffer.from(link.receipt);
      const receipt = verifyReceipt(receiptBytes, this.key);
      return {
        objectId: receipt.objectId, surveyId: receipt.surveyId,
        surveyFingerprint: receipt.surveyFingerprint, surveyObservedAt: 0,
        objectLabel: link.object_label, dueAt: Number(link.due_at),
        from: receipt.from, to: receipt.to, seal: receipt.seal,
        handoffId: receipt.id, handoffDigest: digest(receiptBytes).toString('hex'),
        handoffAt: Number(link.handoff_at),
      };
    }
    if (!request.objectId) {
      throw new DeskFault('invalid', 'permit request requires handoffId or objectId');
    }
    const loan = this.catalogue.loan(request.objectId);
    const existing = this.db.query.prepare(
      'SELECT id AS handoff_id, receipt AS receipt, issued_at AS handoff_at FROM handoffs WHERE object_id=?',
    ).get(loan.id) as { handoff_id: string; receipt: Uint8Array; handoff_at: number } | undefined;
    if (existing && existing.receipt instanceof Uint8Array) {
      const receiptBytes = Buffer.from(existing.receipt);
      const receipt = verifyReceipt(receiptBytes, this.key);
      return {
        objectId: receipt.objectId, surveyId: receipt.surveyId,
        surveyFingerprint: receipt.surveyFingerprint, surveyObservedAt: 0,
        objectLabel: loan.label, dueAt: loan.dueAt,
        from: receipt.from, to: receipt.to, seal: receipt.seal,
        handoffId: receipt.id, handoffDigest: digest(receiptBytes).toString('hex'),
        handoffAt: Number(existing.handoff_at),
      };
    }
    if (!request.seal) {
      throw new DeskFault('invalid', 'a permit issued without a handoff requires the physical seal identifier');
    }
    const seal = token(request.seal, 'seal');
    if (request.from !== undefined && request.from !== loan.custodian) {
      throw new DeskFault('forbidden', 'permit sender must be the current custodian');
    }
    if (request.to !== undefined && request.to !== loan.owner) {
      throw new DeskFault('forbidden', 'permit receiver must be the owning institution');
    }
    const latest = this.db.query.prepare(`SELECT id, fingerprint, observed_at FROM surveys
      WHERE object_id=? AND phase='return' ORDER BY observed_at DESC LIMIT 1`).get(loan.id) as
      | { id: string; fingerprint: string; observed_at: number }
      | undefined;
    if (!latest) {
      throw new DeskFault('conflict', 'a return survey is required before a transport permit');
    }
    if (request.surveyId) {
      token(request.surveyId, 'survey id');
      if (request.surveyId !== String(latest.id)) {
        throw new DeskFault('conflict', 'transport permit must use the latest return survey');
      }
    }
    return {
      objectId: loan.id, surveyId: String(latest.id), surveyFingerprint: String(latest.fingerprint),
      surveyObservedAt: Number(latest.observed_at), objectLabel: loan.label, dueAt: loan.dueAt,
      from: loan.custodian, to: loan.owner, seal,
      handoffId: '', handoffDigest: UNBOUND_DIGEST,
    };
  }

  permit(id: string): Buffer {
    token(id, 'permit id');
    const row = this.db.query.prepare('SELECT permit FROM transport_permits WHERE id=?').get(id);
    if (!row || !(row.permit instanceof Uint8Array)) {
      throw new DeskFault('missing', 'transport permit not found');
    }
    return Buffer.from(row.permit);
  }

  permitForHandoff(handoffId: string): Buffer {
    token(handoffId, 'handoff id');
    const row = this.db.query.prepare('SELECT permit FROM transport_permits WHERE handoff_id=?')
      .get(handoffId);
    if (!row || !(row.permit instanceof Uint8Array)) {
      throw new DeskFault('missing', 'transport permit for this handoff not found');
    }
    return Buffer.from(row.permit);
  }

  /* Vocabulary aliases for callers that name the document after its purpose. */
  issueTransport(request: PermitRequest): PermitResult {
    return this.issuePermit(request);
  }

  issueTransportPermit(request: PermitRequest): PermitResult {
    return this.issuePermit(request);
  }

  issueTransportReceipt(request: PermitRequest): PermitResult {
    return this.issuePermit(request);
  }

  transportPermit(id: string): Buffer {
    return this.permit(id);
  }

  transportReceipt(id: string): Buffer {
    return this.permit(id);
  }
}
