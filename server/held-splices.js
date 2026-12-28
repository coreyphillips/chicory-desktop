'use strict';

/**
 * A channel held because a splice it had taken in at zero confirmations can no
 * longer confirm: its coins were spent elsewhere (coreyphillips/beignet#2248).
 * The engine names such a channel in GET /channels and GET /balance. Two things
 * it does not say are added here, for every client of the manager.
 *
 * The check. From the first to the fifth confirmation of the other spend the
 * engine only refuses new payments over the channel. Its row then reads
 * `htlcUsable: false` with no reason beside it, and the reason is in the action
 * log alone (coreyphillips/beignet#2412). The row gets it as `fundingCheck`.
 *
 * The memory. The engine's receipt of a direct funding says PAID for good, also
 * when the splice it paid into was cancelled, and with the channel closed
 * nothing else says so. The cancelled splices are kept per wallet, and their
 * receipts are marked `cancelled`.
 */

const path = require('path');
const { JsonlLog } = require('./jsonl-log');

const OVER = new Set(['CLOSED', 'FORCE_CLOSED']);
// What a row says when the channel takes no payments for some other reason.
const REASONS = [
	'fundingConflict', 'fundingCheck', 'conversion', 'auxiliary', 'fundingUnaccounted', 'restoreRevokedRisk',
	'restoreRecencyUnproven', 'reestablishRecencyUnproven', 'reestablishSecretMissing'
];

/** A channel's fundings, oldest first: each splice spends the output of the one before it. */
const fundingsOf = (row) => [...(row.previousFundingTxids ?? []), row.fundingTxid, row.pendingSpliceTxid].filter(Boolean);

const unexplained = (row) =>
	row.htlcUsable === false &&
	(row.state === 'NORMAL' || (row.state === 'SPLICING' && row.payThroughSplice !== false)) &&
	!(row.ffor && !row.ffor.concurrent) &&
	!REASONS.some((reason) => row[reason]);

/**
 * The checks of `rows` by channel, read from the engine's action log. This is
 * the one place that reads it, and only for a channel that takes no payments
 * without saying why, so an ordinary wallet is asked nothing more. An engine
 * that puts `fundingCheck` on the row itself leaves nothing to do here.
 */
async function readFundingChecks(rows, call) {
	const checks = new Map();
	const asked = rows.filter(unexplained);
	if (!asked.length) return checks;
	const entries = await call('GET', '/logs?category=splice&limit=200');
	for (const row of asked) {
		// Newest first, so the first word on a splice is the last one said.
		const said = new Map();
		for (const { action, data } of entries) {
			if (data?.channelId !== row.channelId || said.has(data.spliceTxid)) continue;
			if (action === 'adopted_conflict_soft') said.set(data.spliceTxid, data);
			if (action === 'adopted_conflict_soft_cleared') said.set(data.spliceTxid, null);
		}
		const spliceTxid = fundingsOf(row).find((txid) => said.get(txid));
		if (!spliceTxid) continue;
		const { conflictTxid, depth } = said.get(spliceTxid);
		checks.set(row.channelId, { spliceTxid, conflictTxid, depth });
	}
	return checks;
}

/** A wallet's cancelled splices, which outlive the channel and the manager. */
class HeldSplices {
	constructor(dir, { warn } = {}) {
		this.log = new JsonlLog(path.join(dir, 'held-splices.jsonl'), { label: 'held splices', warn });
	}

	txids() {
		const txids = new Set();
		for (const { cancelled = [], restored = [] } of this.log.all()) {
			for (const txid of cancelled) txids.add(txid);
			for (const txid of restored) txids.delete(txid);
		}
		return txids;
	}

	/**
	 * Takes in the daemon's channels: a held splice and what was taken in on top
	 * of it are cancelled, and an open channel that took one in without a hold
	 * shows that it confirmed after all. A splice it still waits for shows nothing.
	 */
	learn(rows) {
		const known = this.txids();
		for (const row of rows) {
			const fundings = fundingsOf(row);
			const held = row.fundingConflict?.spliceTxid;
			const at = fundings.indexOf(held);
			const cancelled = held ? (at < 0 ? [held] : fundings.slice(at)).filter((txid) => !known.has(txid)) : [];
			const restored = held || OVER.has(row.state) ? [] : fundings.filter((txid) => txid !== row.pendingSpliceTxid && known.has(txid));
			if (cancelled.length || restored.length)
				this.log.append({ timestamp: Date.now(), channelId: row.channelId, ...(held ? { cancelled } : { restored }) });
		}
	}
}

function mountHeldSplices(app, manager) {
	// Whatever this cannot answer falls through to the daemon's own answer.
	const route = (name, add) =>
		app.get(`/wallets/:id/api/${name}`, (req, res, next) => {
			const { id } = req.params;
			if (!manager.target(id) || !manager.runtimeState(id).proc) return next();
			const at = req.originalUrl.indexOf('?');
			const call = (method, apiPath) => manager._daemonCall(manager.registry.get(id), method, apiPath);
			call('GET', `/${name}${at < 0 ? '' : req.originalUrl.slice(at)}`)
				.then((rows) => (Array.isArray(rows) && manager.registry.get(id) ? add(rows, manager.heldSplices(id), call) : rows))
				.then((result) => {
					res.setHeader('Cache-Control', 'no-store');
					res.json({ ok: true, result });
				})
				.catch(() => next());
		});
	route('channels', async (rows, held, call) => {
		held.learn(rows);
		const checks = await readFundingChecks(rows, call).catch(() => new Map());
		return rows.map((row) => (checks.has(row.channelId) ? { ...row, fundingCheck: checks.get(row.channelId) } : row));
	});
	route('direct-funding/received', (rows, held) => {
		const cancelled = held.txids();
		return rows.map((row) => (cancelled.has(row.fundingTxid) ? { ...row, cancelled: true } : row));
	});
}

module.exports = { HeldSplices, mountHeldSplices };
