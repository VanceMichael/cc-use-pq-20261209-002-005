import type { Custody, PermitRequest, PermitResult } from './handoff.js';

export {
  sealPermit,
  verifyPermit,
  sealTransportPermit,
  verifyTransportPermit,
  sealTransportReceipt,
  verifyTransportReceipt,
  sealTransport,
  verifyTransport,
  type TransportPermit,
  type PermitZone,
  type PermitDisposition,
  UNBOUND_DIGEST,
} from './permit.js';

/**
 * Outbound transport counter surface. The permit bytes are produced by the
 * custody service (which owns the signing key and the handoff records); this
 * facade gives the transport workflow its own named entry point.
 */
export class TransportDesk {
  constructor(private readonly custody: Custody) {}

  issue(request: PermitRequest): PermitResult {
    return this.custody.issuePermit(request);
  }

  issuePermit(request: PermitRequest): PermitResult {
    return this.custody.issuePermit(request);
  }

  issueTransport(request: PermitRequest): PermitResult {
    return this.custody.issuePermit(request);
  }

  issueTransportPermit(request: PermitRequest): PermitResult {
    return this.custody.issuePermit(request);
  }

  issueTransportReceipt(request: PermitRequest): PermitResult {
    return this.custody.issuePermit(request);
  }

  receipt(id: string): Buffer {
    return this.custody.permit(id);
  }

  permit(id: string): Buffer {
    return this.custody.permit(id);
  }

  transportPermit(id: string): Buffer {
    return this.custody.permit(id);
  }

  transportReceipt(id: string): Buffer {
    return this.custody.permit(id);
  }

  forHandoff(handoffId: string): Buffer {
    return this.custody.permitForHandoff(handoffId);
  }
}

export const Transport = TransportDesk;
