import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import {
  acceptArrival, arrival, heldSurvey, plan, request, returned, sampleKey, setup,
} from '../examples/scenario.js';
import { CollectionDesk } from '../src/desk/desk.js';
import { createDeskServer } from '../src/desk/server.js';
import { explainPermitLink } from '../src/desk/inspection.js';
import { decodeEnvelope, DeskFault } from '../src/protocol/format.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';
import { sealReceipt, verifyReceipt } from '../src/custody/receipt.js';
import {
  sealPermit, verifyPermit, verifyTransportPermit, UNBOUND_DIGEST, type TransportPermit,
} from '../src/custody/permit.js';

const keyHex = sampleKey.toString('hex');
const evidence = '复核确认量差来自可接受的位置误差';
const clearanceInput = {
  reviewer: 'CURATOR', institution: 'OWNER', evidence, decidedAt: 450,
};

function fixture(t: TestContext): CollectionDesk {
  const desk = setup();
  t.after(() => desk.close());
  return desk;
}

/** Arrival + held return + closing clearance + handoff + handoff-bound permit. */
function releasedScenario(t: TestContext, permitId = 'PERMIT-1') {
  const desk = fixture(t);
  acceptArrival(desk);
  const heldBytes = encodeSurvey(heldSurvey());
  desk.intake.accept(heldBytes);
  desk.conservation.recordClearance('RET-1', clearanceInput);
  const handoff = desk.custody.issue(request);
  const receipt = verifyReceipt(handoff.receipt, sampleKey);
  const issued = desk.custody.issuePermit({ id: permitId, handoffId: request.id, issuedAt: 520 });
  const permit = verifyPermit(issued.permit, sampleKey);
  return { desk, heldBytes, handoff, receipt, permitBytes: issued.permit, permit };
}

test('transport permit codec uses purpose 3, round-trips and rejects every prefix', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(returned));
  const handoff = desk.custody.issue(request);
  const issued = desk.custody.issuePermit({ id: 'PERMIT-CLEAR', handoffId: request.id, issuedAt: 520 });
  const bytes = issued.permit;
  assert.equal(bytes[5], 3);
  assert.equal(verifyTransportPermit(bytes, sampleKey).id, 'PERMIT-CLEAR');
  const envelope = bytes.subarray(0, bytes.length - 32);
  assert.throws(() => decodeEnvelope(envelope, 'handoff'), /wrong purpose/);
  assert.throws(() => decodeEnvelope(envelope, 'survey'), /wrong purpose/);
  assert.equal(decodeEnvelope(envelope, 'transport').records.length, 4);

  for (let length = 0; length < bytes.length; length += 1) {
    assert.throws(() => verifyPermit(bytes.subarray(0, length), sampleKey), (error: unknown) =>
      error instanceof DeskFault && error.code === 'invalid');
  }
  const tampered = Buffer.from(bytes);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => verifyPermit(tampered, sampleKey), /could not be verified/);
  const bodyTampered = Buffer.from(bytes);
  bodyTampered[40] ^= 3;
  assert.throws(() => verifyPermit(bodyTampered, sampleKey), /checksum|could not be verified/);
  assert.throws(() => verifyPermit(bytes, Buffer.alloc(32)), /could not be verified/);
  assert.throws(() => verifyReceipt(bytes, sampleKey), /wrong purpose/);
  assert.throws(() => verifyPermit(handoff.receipt, sampleKey), /wrong purpose/);
});

test('the transport permit carries seal, object, release state and complete dispositions but no readings or reasons', t => {
  const { receipt, handoff, permitBytes, permit } = releasedScenario(t);
  assert.equal(permit.id, 'PERMIT-1');
  assert.equal(permit.handoffId, 'HANDOFF-1');
  assert.equal(permit.objectId, plan.id);
  assert.equal(permit.objectLabel, plan.label);
  assert.equal(permit.from, 'HOST');
  assert.equal(permit.to, 'OWNER');
  assert.equal(permit.surveyId, 'RET-1');
  assert.equal(permit.seal, request.seal);
  assert.equal(permit.issuedAt, 520);
  assert.equal(permit.release, 'released');
  assert.equal(permit.basis, 'reviewed');
  assert.equal(permit.surveyFingerprint, receipt.surveyFingerprint);
  assert.equal(permit.handoffDigest, createHash('sha256').update(handoff.receipt).digest('hex'));
  assert.deepEqual(permit.zones, [
    { zone: 'BASE', metric: 'width', disposition: 'within-tolerance' },
    { zone: 'RIM', metric: 'moisture', disposition: 'within-tolerance' },
    { zone: 'RIM', metric: 'width', disposition: 'reviewed' },
  ]);
  // The document must not embed the review explanation or any measurement field.
  assert.ok(!permitBytes.includes(Buffer.from(evidence, 'utf8')));
  const json = JSON.stringify(permit);
  assert.doesNotMatch(json, /"(delta|baseline|observed|evidence|value|tolerance|requiresReview|clearance)":/);
  // The raw restricted return packet still carries the readings and remains available.
  const returnPacket = decodeSurvey(encodeSurvey(heldSurvey()));
  assert.equal(returnPacket.readings.find(row => row.zone === 'RIM' && row.metric === 'width')?.value, 173);
});

test('the open conservation exception withholds the permit in direct decision mode and release succeeds after clearance', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(heldSurvey()));
  assert.throws(
    () => desk.custody.issuePermit({ id: 'PERMIT-EARLY', objectId: plan.id, seal: request.seal, issuedAt: 450 }),
    (error: unknown) => error instanceof DeskFault && error.code === 'conflict' &&
      /review blocks transport permit/.test(error.message),
  );
  // A handoff-bound permit cannot exist before its handoff either.
  assert.throws(
    () => desk.custody.issuePermit({ id: 'PERMIT-X', handoffId: request.id, issuedAt: 520 }),
    (error: unknown) => error instanceof DeskFault && error.code === 'missing',
  );
  desk.conservation.recordClearance('RET-1', clearanceInput);
  const direct = desk.custody.issuePermit({
    id: 'PERMIT-DIRECT', objectId: plan.id, surveyId: 'RET-1', seal: request.seal, issuedAt: 450,
  });
  const doc = verifyPermit(direct.permit, sampleKey);
  assert.equal(doc.handoffId, '');
  assert.equal(doc.handoffDigest, UNBOUND_DIGEST);
  assert.equal(doc.basis, 'reviewed');
  assert.deepEqual(doc.zones.filter(zone => zone.disposition === 'reviewed')
    .map(zone => [zone.zone, zone.metric]), [['RIM', 'width']]);
  // The handoff is recorded afterwards and the two credentials still pair via the decision anchors.
  const handoff = desk.custody.issue(request);
  const receipt = verifyReceipt(handoff.receipt, sampleKey);
  const link = explainPermitLink(doc, receipt, handoff.receipt, decodeSurvey(encodeSurvey(heldSurvey())));
  assert.deepEqual(link.issues, []);
  assert.equal(link.consistent, true);
});

test('permit issuance is idempotent, freezes bytes, and rejects a second permit for one handoff', t => {
  const { desk, handoff, permitBytes } = releasedScenario(t, 'PERMIT-IDEM');
  const retry = desk.custody.issuePermit({ id: 'PERMIT-IDEM', handoffId: request.id, issuedAt: 520 });
  assert.equal(retry.repeated, true);
  assert.deepEqual(retry.permit, permitBytes);
  assert.deepEqual(desk.custody.permit('PERMIT-IDEM'), permitBytes);
  assert.deepEqual(desk.custody.permitForHandoff(request.id), permitBytes);
  assert.throws(
    () => desk.custody.issuePermit({ id: 'PERMIT-IDEM', handoffId: request.id, issuedAt: 530 }),
    /different transport permit/,
  );
  assert.throws(
    () => desk.custody.issuePermit({ id: 'PERMIT-SECOND', handoffId: request.id, issuedAt: 520 }),
    /already has a transport permit/,
  );
  assert.throws(() => desk.custody.permit('MISSING'), /transport permit not found/);
  assert.throws(() => desk.custody.permitForHandoff('HANDOFF-OTHER'), /not found/);
  assert.equal(desk.history(plan.id, 0, 50).map(event => event.action).at(-1), 'transport-permit-issued');
  assert.deepEqual(desk.lookup(plan.id).transport, {
    id: 'PERMIT-IDEM', handoffId: 'HANDOFF-1', issuedAt: 520,
  });
  // The original handoff credential and its permissions are untouched.
  const receipt = verifyReceipt(handoff.receipt, sampleKey);
  assert.equal(receipt.id, request.id);
  assert.equal(receipt.clearedBy, 'CURATOR');
});

test('the link audit accepts the twin documents and reports each splice/wrong-choice fault', t => {
  const { desk, handoff, receipt, permit, permitBytes } = releasedScenario(t);
  const returned = decodeSurvey(encodeSurvey(heldSurvey()));
  assert.deepEqual(explainPermitLink(permit, receipt, handoff.receipt), {
    consistent: true, permit: 'PERMIT-1', handoff: 'HANDOFF-1', released: true,
    basis: 'reviewed', checkedZones: 3, issues: [],
  });
  assert.equal(explainPermitLink(permit, receipt, handoff.receipt, returned).consistent, true);

  const kindsOf = (doc: TransportPermit, bytes: Buffer = handoff.receipt) =>
    explainPermitLink(doc, receipt, bytes).issues.map(issue => issue.kind);

  // Wrong object selected: a validly signed permit for another object is detected by the link.
  const wrongObject = verifyPermit(sealPermit({ ...permit, id: 'PERMIT-WRONG', objectId: 'DRUM-OTHER' }, sampleKey), sampleKey);
  assert.equal(explainPermitLink(wrongObject, receipt, handoff.receipt).consistent, false);
  assert.ok(kindsOf(wrongObject).includes('object'));

  // Each tampered binding anchor produces its named issue.
  const identitySwap = verifyPermit(sealPermit({ ...permit, handoffId: 'HANDOFF-OLD' }, sampleKey), sampleKey);
  assert.ok(kindsOf(identitySwap).includes('identity'));
  const partySwap = verifyPermit(sealPermit({ ...permit, from: 'OTHER' }, sampleKey), sampleKey);
  assert.ok(kindsOf(partySwap).includes('parties'));
  const sealSwap = verifyPermit(sealPermit({ ...permit, seal: 'SEAL-OLD' }, sampleKey), sampleKey);
  assert.ok(kindsOf(sealSwap).includes('seal'));
  const surveySwap = verifyPermit(sealPermit({
    ...permit, surveyId: 'RET-OLD', surveyFingerprint: 'b'.repeat(64),
  }, sampleKey), sampleKey);
  assert.ok(kindsOf(surveySwap).includes('survey'));
  const digestSwap = verifyPermit(sealPermit({ ...permit, handoffDigest: 'c'.repeat(64) }, sampleKey), sampleKey);
  assert.ok(kindsOf(digestSwap).includes('binding'));
  const dateSwap = verifyPermit(sealPermit({ ...permit, issuedAt: 100 }, sampleKey), sampleKey);
  assert.ok(kindsOf(dateSwap).includes('dates'));

  // Scope gap: a permit omitting one mandatory zone cannot cover the full disposition range.
  const partial = verifyPermit(sealPermit({ ...permit, id: 'PERMIT-PARTIAL', zones: permit.zones.slice(1) }, sampleKey), sampleKey);
  const partialLink = explainPermitLink(partial, receipt, handoff.receipt);
  assert.equal(partialLink.consistent, false);
  assert.ok(partialLink.issues.some(issue => issue.kind === 'coverage' && issue.scope === 'BASE/width'));

  // An old credential from a previous loan paired with the current receipt is rejected on every anchor.
  desk.catalogue.addLoan({ ...plan, id: 'DRUM-OLD' });
  desk.intake.accept(encodeSurvey({ ...arrival, id: 'ARR-OLD', objectId: 'DRUM-OLD' }));
  desk.intake.accept(encodeSurvey({ ...heldSurvey(), id: 'RET-OLD', objectId: 'DRUM-OLD' }));
  desk.conservation.recordClearance('RET-OLD', { ...clearanceInput });
  const oldHandoff = desk.custody.issue({
    id: 'HANDOFF-OLD', objectId: 'DRUM-OLD', surveyId: 'RET-OLD',
    from: 'HOST', to: 'OWNER', issuedAt: 500, seal: 'SEAL-OLD',
  });
  const oldReceipt = verifyReceipt(oldHandoff.receipt, sampleKey);
  const oldPermitBytes = desk.custody.issuePermit({ id: 'PERMIT-OLD', handoffId: 'HANDOFF-OLD', issuedAt: 520 })
    .permit;
  const oldPermit = verifyPermit(oldPermitBytes, sampleKey);
  const splicedLink = explainPermitLink(oldPermit, receipt, handoff.receipt);
  assert.equal(splicedLink.consistent, false);
  for (const kind of ['identity', 'object', 'seal', 'survey', 'binding'] as const) {
    assert.ok(splicedLink.issues.some(issue => issue.kind === kind), kind);
  }
  // Supplying the old receipt bytes with the current permit breaks the exact-byte binding.
  const staleReceiptLink = explainPermitLink(permit, oldReceipt, oldHandoff.receipt);
  assert.equal(staleReceiptLink.consistent, false);
  assert.ok(staleReceiptLink.issues.some(issue => issue.kind === 'binding'));

  // Concatenating an old credential onto the current file is a structural rejection.
  assert.throws(() => verifyPermit(Buffer.concat([oldPermitBytes, permitBytes]), sampleKey), /length|checksum|purpose/);
  assert.throws(() => verifyPermit(Buffer.concat([permitBytes, oldPermitBytes]), sampleKey), /length|checksum|purpose/);
});

test('HTTP serves the permit through the documented and alias routes and enforces the gate', async t => {
  const desk = setup();
  t.after(() => desk.close());
  const server = createDeskServer(desk);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, data: unknown) => fetch(base + path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  });
  const upload = (data: Buffer) => fetch(base + '/surveys', {
    method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
  });

  await upload(encodeSurvey(arrival));
  await upload(encodeSurvey(heldSurvey()));
  const blocked = await post('/transport-permits', { id: 'PERMIT-1', objectId: plan.id, seal: request.seal, issuedAt: 450 });
  assert.equal(blocked.status, 409);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.code, 'conflict');
  assert.match(blockedBody.error, /review blocks transport/);

  const badBody = await post('/transport-permits', { id: 'PERMIT-BAD', handoffId: 'HANDOFF-1' });
  assert.equal(badBody.status, 400);
  assert.equal((await badBody.json()).code, 'invalid');
  const missingHandoff = await post('/transport-permits', { id: 'PERMIT-NO', handoffId: 'HANDOFF-NO', issuedAt: 520 });
  assert.equal(missingHandoff.status, 404);

  const decision = await post('/surveys/RET-1/clearance', clearanceInput);
  assert.equal(decision.status, 200);
  await post('/handoffs', request);

  const issued = await post('/transport-permits', { id: 'PERMIT-1', handoffId: 'HANDOFF-1', issuedAt: 520 });
  assert.equal(issued.status, 201);
  assert.equal(issued.headers.get('content-type'), 'application/octet-stream');
  const bytes = Buffer.from(await issued.arrayBuffer());
  assert.equal(verifyPermit(bytes, sampleKey).seal, 'SEAL-39');
  assert.ok(!bytes.includes(Buffer.from(evidence, 'utf8')));

  const retry = await post('/transport-permits', { id: 'PERMIT-1', handoffId: 'HANDOFF-1', issuedAt: 520 });
  assert.equal(retry.status, 200);
  assert.deepEqual(Buffer.from(await retry.arrayBuffer()), bytes);

  for (const path of [
    '/transport-permits/PERMIT-1/permit',
    '/permits/PERMIT-1/permit',
    '/transport-receipts/PERMIT-1/receipt',
    '/handoffs/HANDOFF-1/permit',
  ]) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes, path);
  }
  const review = await (await fetch(base + '/surveys/RET-1/review')).json();
  assert.equal(review.state, 'reviewed');
  assert.equal(review.clearance.evidence, evidence);
  assert.equal(review.comparisons.length, 3);
  const card = await (await fetch(base + '/loans/DRUM-17')).json();
  assert.equal(card.transport.id, 'PERMIT-1');
  // The museum receipt route still serves the original restricted credential.
  const receiptResponse = await fetch(base + '/handoffs/HANDOFF-1/receipt');
  assert.equal(receiptResponse.status, 200);
  assert.equal(verifyReceipt(Buffer.from(await receiptResponse.arrayBuffer()), sampleKey).clearedBy, 'CURATOR');
});

test('offline CLI verifies the permit and pairs it with the receipt, exiting 2 on mismatch', t => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-permit-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mainJs = fileURLToPath(new URL('../src/main.js', import.meta.url));
  const desk = setup(join(dir, 'cli.sqlite'));
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(heldSurvey()));
  desk.conservation.recordClearance('RET-1', clearanceInput);
  const handoff = desk.custody.issue(request);
  const permitBytes = desk.custody.issuePermit({ id: 'PERMIT-CLI', handoffId: request.id, issuedAt: 520 }).permit;
  writeFileSync(join(dir, 'permit.bin'), permitBytes);
  writeFileSync(join(dir, 'receipt.bin'), handoff.receipt);
  writeFileSync(join(dir, 'return.bin'), encodeSurvey(heldSurvey()));
  desk.close();

  const env = { ...process.env, DESK_KEY: keyHex, NODE_OPTIONS: '--disable-warning=ExperimentalWarning' };
  const run = (args: string[]) => execFileSync(process.execPath, [mainJs, ...args], {
    env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const permitJson = JSON.parse(run(['verify-permit', join(dir, 'permit.bin')]));
  assert.equal(permitJson.id, 'PERMIT-CLI');
  assert.equal(permitJson.zones.length, 3);
  assert.equal(JSON.parse(run(['verify-transport', join(dir, 'permit.bin')])).seal, 'SEAL-39');

  const linkJson = JSON.parse(run(['check-link', join(dir, 'permit.bin'), join(dir, 'receipt.bin'), join(dir, 'return.bin')]));
  assert.equal(linkJson.consistent, true);
  assert.equal(linkJson.checkedZones, 3);

  // Backward-compatible museum CLI still verifies the original handoff receipt.
  const receiptJson = JSON.parse(run(['verify', join(dir, 'receipt.bin')]));
  assert.equal(receiptJson.id, 'HANDOFF-1');

  // Truncated file is reported as a domain error with non-zero exit.
  writeFileSync(join(dir, 'truncated.bin'), permitBytes.subarray(0, permitBytes.length - 40));
  assert.throws(() => run(['verify-permit', join(dir, 'truncated.bin')]), /truncated|checksum|length/);

  // An old credential paired with the current permit yields exit code 2.
  const oldDesk = setup(join(dir, 'old.sqlite'));
  oldDesk.catalogue.addLoan({ ...plan, id: 'DRUM-OLD' });
  oldDesk.intake.accept(encodeSurvey({ ...arrival, id: 'ARR-OLD', objectId: 'DRUM-OLD' }));
  oldDesk.intake.accept(encodeSurvey({ ...heldSurvey(), id: 'RET-OLD', objectId: 'DRUM-OLD' }));
  oldDesk.conservation.recordClearance('RET-OLD', { ...clearanceInput });
  const oldReceipt = oldDesk.custody.issue({
    id: 'HANDOFF-OLD', objectId: 'DRUM-OLD', surveyId: 'RET-OLD',
    from: 'HOST', to: 'OWNER', issuedAt: 500, seal: 'SEAL-OLD',
  }).receipt;
  writeFileSync(join(dir, 'old-receipt.bin'), oldReceipt);
  oldDesk.close();
  let exitCode: number | undefined;
  let linkOutput = '';
  try {
    run(['check-link', join(dir, 'permit.bin'), join(dir, 'old-receipt.bin')]);
  } catch (error) {
    exitCode = (error as { status?: number }).status;
    linkOutput = String((error as { stdout?: string }).stdout ?? '');
  }
  assert.equal(exitCode, 2);
  const mismatch = JSON.parse(linkOutput);
  assert.equal(mismatch.consistent, false);
  assert.ok(mismatch.issues.some((issue: { kind: string }) => issue.kind === 'binding'));
});

test('a v1 database with an old handoff credential migrates and the credential stays verifiable', t => {
  const dir = mkdtempSync(join(tmpdir(), 'desk-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(`
    CREATE TABLE handoffs (
      id TEXT PRIMARY KEY,
      request_sha TEXT NOT NULL,
      object_id TEXT NOT NULL UNIQUE,
      survey_id TEXT NOT NULL,
      issued_at INTEGER NOT NULL,
      receipt BLOB NOT NULL
    ) STRICT;
    PRAGMA user_version = 1;`);
  const oldReceipt = sealReceipt({
    id: 'HANDOFF-LEGACY', objectId: 'DRUM-17', from: 'HOST', to: 'OWNER',
    surveyId: 'RET-1', seal: 'SEAL-39', issuedAt: 500, clearedBy: '',
    surveyFingerprint: 'a'.repeat(64),
    entries: [{ zone: 'BASE', metric: 'width', delta: -4 }],
  }, sampleKey);
  legacy.prepare('INSERT INTO handoffs VALUES(?,?,?,?,?,?)')
    .run('HANDOFF-LEGACY', 'request-sha', 'DRUM-17', 'RET-1', 500, oldReceipt);
  legacy.close();

  const desk = new CollectionDesk(path, sampleKey);
  try {
    const stored = desk.custody.receipt('HANDOFF-LEGACY');
    assert.deepEqual(stored, oldReceipt);
    const opened = verifyReceipt(stored, sampleKey);
    assert.equal(opened.id, 'HANDOFF-LEGACY');
    assert.equal(opened.entries[0]?.delta, -4);
    // The migrated schema exposes the new permit table.
    assert.throws(() => desk.custody.permitForHandoff('HANDOFF-LEGACY'), /not found/);
  } finally {
    desk.close();
  }
});
