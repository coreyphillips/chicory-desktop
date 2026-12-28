'use strict';

/**
 * Run with: npm test (from server/).
 *
 * What the manager adds to a channel that is held, or only being checked,
 * after a deposit that was cancelled (coreyphillips/beignet#2248): the check on
 * the channel's row, and the memory of cancelled deposits that outlives the
 * channel and the manager.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { HeldSplices, mountHeldSplices } = require('./held-splices');
const { ChannelEventLog } = require('./channel-events');
const { WalletManager } = require('./wallet-manager');

const CHANNEL = 'c1'.repeat(32), OTHER = 'c2'.repeat(32);
const HOME = 'a0'.repeat(32), DEPOSIT = 'd1'.repeat(32), LATER = 'd2'.repeat(32), RIVAL = 'e1'.repeat(32);
const LOGS = 'GET /logs?category=splice&limit=200';

/** A row as Beignet 0.47.11 lists it, on a deposit it took in at zero confirmations. */
const row = (extra = {}) => ({
	channelId: CHANNEL, peerPubkey: '02' + '11'.repeat(32), state: 'NORMAL', localBalanceSats: 150000, maxSendableSats: 148000,
	fundingTxid: DEPOSIT, previousFundingTxids: [HOME], lockedFundingTxids: [HOME, DEPOSIT], htlcUsable: true, ...extra
});
const closedToPayments = (extra = {}) => row({ htlcUsable: false, maxSendableSats: 0, ...extra });
const conflict = (extra = {}) => ({
	spliceTxid: DEPOSIT, conflictTxid: RIVAL, inputIndex: 1, height: 200, previousFundingTxid: HOME, exit: 'earlier-funding-close', ...extra
});
const held = (extra = {}) => closedToPayments({ fundingConflict: conflict(), ...extra });
/** The engine's action log, newest first. */
const entry = (action, data = {}) => ({
	category: 'splice', action, timestamp: 1,
	data: { channelId: CHANNEL, spliceTxid: DEPOSIT, ...(action.endsWith('cleared') ? { reason: 'gone' } : { conflictTxid: RIVAL, inputIndex: 1, height: 200, depth: 1 }), ...data }
});
const soft = (depth, data) => entry('adopted_conflict_soft', { depth, ...data });
const lifted = (data) => entry('adopted_conflict_soft_cleared', data);
const receipt = (extra = {}) => ({ requestId: 'r1', status: 'PAID', amountSats: 60000, fundingTxid: DEPOSIT, paidAt: 5, ...extra });

async function harness(t, { channels = [row()], logs = [], receipts = [receipt()], dir } = {}) {
	dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'chicory-held-splices-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const answers = { '/channels': channels, '/logs': logs, '/direct-funding/received': receipts };
	const m = Object.create(WalletManager.prototype);
	m.registry = { get: (id) => (id === 'w1' ? { id, name: 'Wallet' } : undefined) };
	m.runtime = new Map();
	m.runtimeState('w1').proc = { pid: 1 };
	m.target = (id) => (id === 'w1' ? 'http://127.0.0.1:1' : null);
	m.paths = () => ({ base: dir });
	m.heldSpliceLogs = new Map();
	m.lines = [];
	m._log = (_id, line) => m.lines.push(line);
	m.calls = [];
	m._daemonCall = async (_rec, method, route) => {
		m.calls.push(`${method} ${route}`);
		const answer = answers[route.split('?')[0]];
		if (answer instanceof Error) throw answer;
		return structuredClone(answer);
	};
	const app = express();
	mountHeldSplices(app, m);
	app.use((req, res) => res.json({ ok: true, result: 'the daemon' }));
	const server = app.listen(0, '127.0.0.1');
	await new Promise((resolve) => server.once('listening', resolve));
	t.after(() => new Promise((resolve) => server.close(resolve)));
	const get = async (route, id = 'w1') =>
		(await (await fetch(`http://127.0.0.1:${server.address().port}/wallets/${id}/api${route}`)).json()).result;
	return { m, answers, get, dir };
}

test('a channel the engine is only checking says so on its row', async (t) => {
	const other = row({ channelId: OTHER, fundingTxid: LATER });
	const { m, get } = await harness(t, { channels: [closedToPayments(), other], logs: [soft(3), soft(2), soft(1), entry('splice_locked')] });
	assert.deepEqual(await get('/channels'), [
		closedToPayments({ fundingCheck: { spliceTxid: DEPOSIT, conflictTxid: RIVAL, depth: 3 } }), other
	]);
	assert.deepEqual(m.calls, ['GET /channels', LOGS]);
});

for (const [name, channel] of [
	['takes payments', row()],
	['is held, and says why', held()],
	['waits for its peer', closedToPayments({ state: 'AWAITING_REESTABLISH', preReestablishState: 'NORMAL' })],
	['is mid-splice and parked', closedToPayments({ state: 'SPLICING', payThroughSplice: false })],
	['holds an offline receive', closedToPayments({ ffor: { state: 'ACTIVE', concurrent: false } })],
	['switches its unit', closedToPayments({ conversion: { stage: 'pending' } })],
	['holds an asset', closedToPayments({ auxiliary: true })],
	['is unproven after a restore', closedToPayments({ restoreRecencyUnproven: true })],
	['is unproven after a reconnect', closedToPayments({ reestablishRecencyUnproven: true })],
	['misses a secret', closedToPayments({ reestablishSecretMissing: true })],
	['may be revoked', closedToPayments({ restoreRevokedRisk: true })],
	['misses its funding', closedToPayments({ fundingUnaccounted: true })],
	['is closing', closedToPayments({ state: 'SHUTTING_DOWN' })],
	['is closed', closedToPayments({ state: 'CLOSED' })],
	['says it is being checked by itself', closedToPayments({ fundingCheck: { spliceTxid: DEPOSIT, conflictTxid: RIVAL, depth: 4 } })]
])
	test(`nothing more is asked of a channel that ${name}`, async (t) => {
		const { m, get } = await harness(t, { channels: [channel], logs: [soft(1)] });
		assert.deepEqual(await get('/channels?limit=5'), [channel], 'the row is as the daemon lists it');
		assert.deepEqual(m.calls, ['GET /channels?limit=5']);
	});

test('a channel that keeps an offline receive beside its payments can still be checked', async (t) => {
	const { get } = await harness(t, { channels: [closedToPayments({ ffor: { state: 'ACTIVE', concurrent: true } })], logs: [soft(1)] });
	assert.equal((await get('/channels'))[0].fundingCheck.depth, 1);
});

test('a check that was lifted, or that is about something else, is not told', async (t) => {
	for (const logs of [
		[],
		[lifted(), soft(2), soft(1)],
		[soft(1, { channelId: OTHER })],
		[soft(1, { spliceTxid: LATER })],
		[entry('adopted_conflict')],
		new Error('no log')
	]) {
		const { get } = await harness(t, { channels: [closedToPayments()], logs });
		assert.deepEqual(await get('/channels'), [closedToPayments()]);
	}
	// Seen again after it was lifted.
	const { get } = await harness(t, { channels: [closedToPayments()], logs: [soft(1), lifted(), soft(2)] });
	assert.equal((await get('/channels'))[0].fundingCheck.depth, 1);
});

test('of two checks the one on the earlier deposit is told, as the engine goes by it', async (t) => {
	const channel = closedToPayments({ fundingTxid: LATER, previousFundingTxids: [HOME, DEPOSIT] });
	const { get } = await harness(t, { channels: [channel], logs: [soft(1, { spliceTxid: LATER }), soft(4)] });
	assert.deepEqual((await get('/channels'))[0].fundingCheck, { spliceTxid: DEPOSIT, conflictTxid: RIVAL, depth: 4 });
});

test('a cancelled deposit stays marked in the receipts, after the channel is gone and the manager restarted', async (t) => {
	const receipts = [receipt(), receipt({ requestId: 'r2', fundingTxid: LATER }), receipt({ requestId: 'r3', fundingTxid: HOME }), { requestId: 'r4', status: 'FAILED' }];
	// The second deposit was taken in on top of the first, and spends its output.
	const stacked = { fundingTxid: LATER, previousFundingTxids: [HOME, DEPOSIT] };
	const { answers, get, dir } = await harness(t, { channels: [held(stacked)], receipts });
	assert.deepEqual(await get('/direct-funding/received'), receipts, 'nothing is known yet');
	await get('/channels');
	const marked = [{ ...receipts[0], cancelled: true }, { ...receipts[1], cancelled: true }, receipts[2], receipts[3]];
	assert.deepEqual(await get('/direct-funding/received'), marked);

	answers['/channels'] = [held({ ...stacked, state: 'FORCE_CLOSED' })];
	await get('/channels');
	// An engine that forgot the conflict once the channel had closed.
	answers['/channels'] = [closedToPayments({ ...stacked, state: 'CLOSED' })];
	await get('/channels');
	assert.deepEqual(await get('/direct-funding/received'), marked);

	const again = await harness(t, { channels: [], receipts, dir });
	assert.deepEqual(await again.get('/direct-funding/received'), marked);
	assert.equal(fs.readFileSync(path.join(dir, 'held-splices.jsonl'), 'utf8').trim().split('\n').length, 1, 'said once');
});

test('a hold that lifts takes the mark away for good', async (t) => {
	const { answers, get, dir } = await harness(t, { channels: [held()] });
	await get('/channels');
	assert.equal((await get('/direct-funding/received'))[0].cancelled, true);
	answers['/channels'] = [row()];
	await get('/channels');
	assert.deepEqual(await get('/direct-funding/received'), [receipt()]);
	assert.deepEqual([...new HeldSplices(dir).txids()], []);
	// And it can come back.
	answers['/channels'] = [held()];
	await get('/channels');
	assert.equal((await get('/direct-funding/received'))[0].cancelled, true);
});

test('a splice that another channel still waits for is not taken for one that confirmed', async (t) => {
	// One transaction in two channels: one took it in and is held, the other has yet to.
	const waiting = row({ channelId: OTHER, fundingTxid: HOME, previousFundingTxids: undefined, pendingSpliceTxid: DEPOSIT });
	const { get, dir } = await harness(t, { channels: [held(), waiting] });
	for (let read = 0; read < 3; read++) await get('/channels');
	assert.equal((await get('/direct-funding/received'))[0].cancelled, true);
	assert.equal(fs.readFileSync(path.join(dir, 'held-splices.jsonl'), 'utf8').trim().split('\n').length, 1, 'said once');
});

test('what a wallet cannot answer goes to the daemon as before', async (t) => {
	const { m, answers, get } = await harness(t);
	assert.equal(await get('/channels', 'w2'), 'the daemon');
	assert.equal(await get('/direct-funding/received', 'w2'), 'the daemon');
	answers['/channels'] = answers['/direct-funding/received'] = new Error('busy');
	assert.equal(await get('/channels'), 'the daemon');
	assert.equal(await get('/direct-funding/received'), 'the daemon');
	m.runtimeState('w1').proc = null;
	m.calls.length = 0;
	assert.equal(await get('/channels'), 'the daemon');
	assert.deepEqual(m.calls, []);
	// An answer of another shape is passed on as it is.
	m.runtimeState('w1').proc = { pid: 1 };
	answers['/channels'] = answers['/direct-funding/received'] = { unexpected: true };
	assert.deepEqual(await get('/channels'), { unexpected: true });
	assert.deepEqual(await get('/direct-funding/received'), { unexpected: true });
});

test('the events are remembered with nobody watching, and each says one plain line', async (t) => {
	const { m, answers, get } = await harness(t, { channels: new Error('busy') });
	const event = { channelId: CHANNEL, spliceTxid: DEPOSIT, conflictTxid: RIVAL };
	await m._noteHeldSplice('w1', 'splice:funding-conflicted', { ...event, inputIndex: 1, height: 200 });
	assert.deepEqual([...m.heldSplices('w1').txids()], [DEPOSIT], 'from the event alone');
	assert.deepEqual(m.lines, [`channel ${CHANNEL} is on hold: a splice it had taken in at zero confirmations can no longer confirm`]);

	await m._noteHeldSplice('w1', 'splice:funding-conflict-cleared', event);
	assert.deepEqual([...m.heldSplices('w1').txids()], []);
	assert.deepEqual(m.lines.slice(1), [`channel ${CHANNEL} is no longer on hold: the splice confirmed after all`]);

	// The row names what was taken in on top of it.
	answers['/channels'] = [held({ fundingTxid: LATER, previousFundingTxids: [HOME, DEPOSIT] })];
	await m._noteHeldSplice('w1', 'splice:funding-conflicted', event);
	assert.deepEqual([...m.heldSplices('w1').txids()], [DEPOSIT, LATER]);
	assert.equal((await get('/direct-funding/received'))[0].cancelled, true);

	m.lines.length = 0;
	for (const [name, data] of [['splice:complete', event], ['splice:conflicted', event], ['splice:funding-conflicted', {}], ['splice:funding-conflicted', undefined]])
		await m._noteHeldSplice('w1', name, data);
	assert.deepEqual(m.lines, []);
	assert.deepEqual([...m.heldSplices('w1').txids()], [DEPOSIT, LATER]);
});

test('the channel keeps both events in its history, with the transactions they are about', (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chicory-held-history-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const log = new ChannelEventLog(dir);
	const event = { timestamp: 7, channelId: CHANNEL, spliceTxid: DEPOSIT, conflictTxid: RIVAL };
	log.record('splice:funding-conflicted', event);
	log.record('splice:funding-conflict-cleared', event);
	assert.deepEqual(log.list({ channelId: CHANNEL }), [
		{ timestamp: 7, event: 'splice:funding-conflicted', channelId: CHANNEL, spliceTxid: DEPOSIT, conflictTxid: RIVAL },
		{ timestamp: 7, event: 'splice:funding-conflict-cleared', channelId: CHANNEL, spliceTxid: DEPOSIT, conflictTxid: RIVAL }
	]);
	assert.equal(log.record('splice:complete', event), null);
});
