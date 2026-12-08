import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { arrival, heldSurvey, request, sampleKey, setup } from './scenario.js';
import { createDeskServer } from '../src/desk/server.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';
import { verifyReceipt } from '../src/custody/receipt.js';
import { verifyPermit } from '../src/custody/permit.js';
import { explainReceipt, explainPermitLink } from '../src/desk/inspection.js';

const desk = setup();
const server = createDeskServer(desk);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address() as AddressInfo;
const base = `http://127.0.0.1:${address.port}`;

const upload = (data: Buffer) => fetch(base + '/surveys', {
  method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
});
const post = (path: string, data: unknown) => fetch(base + path, {
  method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
});

try {
  const first = encodeSurvey(arrival);
  const end = encodeSurvey(heldSurvey());
  let response = await upload(first);
  assert.equal(response.status, 201);
  await response.json();
  response = await upload(end.subarray(0, -1));
  assert.equal(response.status, 400);
  await response.json();
  response = await upload(end);
  assert.equal(response.status, 201);
  assert.equal((await response.json()).assessment.state, 'hold');
  response = await post('/handoffs', request);
  assert.equal(response.status, 409);
  await response.json();
  const blockedPermit = await post('/transport-permits', {
    id: 'PERMIT-BLOCKED', objectId: 'DRUM-17', seal: request.seal, issuedAt: 450,
  });
  assert.equal(blockedPermit.status, 409);
  assert.match((await blockedPermit.json()).error, /review blocks transport/);
  response = await post('/surveys/RET-1/clearance', {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '实物现场复核，无须隔离保管', decidedAt: 450,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).state, 'reviewed');
  response = await post('/handoffs', request);
  assert.equal(response.status, 201);
  const bytes = Buffer.from(await response.arrayBuffer());
  const receipt = verifyReceipt(bytes, sampleKey);
  assert.equal(receipt.clearedBy, 'CURATOR');
  const check = explainReceipt(receipt, decodeSurvey(first), decodeSurvey(end));
  assert.equal(check.consistent, true);

  // The outbound transport counter gets the minimized permit from the same return decision.
  response = await post('/transport-permits', { id: 'PERMIT-1', handoffId: request.id, issuedAt: 520 });
  assert.equal(response.status, 201);
  const permitBytes = Buffer.from(await response.arrayBuffer());
  const permit = verifyPermit(permitBytes, sampleKey);
  assert.equal(permit.id, 'PERMIT-1');
  assert.equal(permit.handoffId, receipt.id);
  assert.equal(permit.seal, request.seal);
  assert.equal(permit.objectId, 'DRUM-17');
  assert.equal(permit.objectLabel, '借展铜鼓甲');
  assert.equal(permit.release, 'released');
  assert.equal(permit.basis, 'reviewed');
  assert.equal(permit.zones.length, 3);
  assert.ok(permit.zones.every(zone =>
    zone.disposition === 'within-tolerance' || zone.disposition === 'reviewed'));
  assert.ok(!permitBytes.includes(Buffer.from('实物现场复核，无须隔离保管', 'utf8')));
  const link = explainPermitLink(permit, receipt, bytes, decodeSurvey(end));
  assert.equal(link.consistent, true);
  const permitDownload = Buffer.from(
    await (await fetch(base + '/transport-permits/PERMIT-1/permit')).arrayBuffer(),
  );
  assert.deepEqual(permitDownload, permitBytes);

  response = await fetch(base + '/loans/DRUM-17');
  const view = await response.json();
  assert.equal(view.loan.custodian, 'OWNER');
  assert.equal(view.loan.status, 'returned');
  assert.equal(view.transport.id, 'PERMIT-1');
  console.log(JSON.stringify({
    handoff: receipt.id, permit: permit.id, custody: view.loan.custodian,
    audit: check, link,
  }));
} finally {
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
  desk.close();
}
