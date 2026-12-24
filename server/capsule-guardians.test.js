'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('adoptCapsuleGuardians writes auth credentials to home/.beignet/config.json, preserves hasGuardianAuth, and refuses pinned guardian edits', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chicory-desktop-capsule-'));
	const prevDataDir = process.env.DATA_DIR;
	process.env.DATA_DIR = dir;
	try {
		delete require.cache[require.resolve('./config')];
		delete require.cache[require.resolve('./wallet-manager')];
		const { WalletManager } = require('./wallet-manager');
		const manager = new WalletManager();
		const id = '33333333-3333-4333-8333-333333333333';
		const p = manager.paths(id);
		for (const d of [p.home, p.data, p.secrets]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
		const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
		fs.writeFileSync(p.mnemonicFile, phrase, { mode: 0o600 });
		fs.writeFileSync(p.tokenFile, 'd'.repeat(64), { mode: 0o600 });
		manager.registry.upsert({
			id,
			name: 'Desktop restoring wallet',
			network: 'regtest',
			port: 4102,
			running: true,
			electrum: { host: '127.0.0.1', port: 50001, tls: false },
			recovery: { mode: 'peer-storage', guardians: [], autoApply: true }
		});
		manager.runtimeState(id).proc = { pid: 1234 };
		const entries = [
			{ guardianId: 'aa'.repeat(32), url: 'https://g1.example', auth: { type: 'bearer', token: 'tok-desktop-1' } },
			{ guardianId: 'bb'.repeat(32), url: 'https://g2.example' },
			{ guardianId: 'cc'.repeat(32), url: `bolt8://${'02' + '22'.repeat(32)}@g3.example:9735` }
		];
		manager._daemonCall = async (_rec, method, route, body) => {
			if (method === 'GET' && route === '/channels') return [];
			if (method === 'GET' && route === '/recovery/status') return { mode: 'quorum', state: 'restore-required' };
			assert.equal(method, 'POST');
			assert.equal(route, '/recovery/capsule-guardians');
			assert.deepEqual(body, { confirm: true });
			return { entries };
		};
		const lifecycle = [];
		manager.stopWallet = async () => { lifecycle.push('stop'); };
		manager.startWallet = async () => { lifecycle.push('start'); };

		const result = await manager.adoptCapsuleGuardians(id, { mode: 'quorum' });
		assert.deepEqual(lifecycle, ['stop', 'start']);
		assert.equal(result.mode, 'quorum');
		assert.equal(result.guardians.length, 3);
		assert.ok(!JSON.stringify(result).includes('tok-desktop-1'));

		const cfg = JSON.parse(fs.readFileSync(path.join(p.home, '.beignet', 'config.json'), 'utf8'));
		assert.equal(cfg.recoveryGuardians[0].auth.token, 'tok-desktop-1');

		const env = manager._daemonEnv(manager.registry.get(id), p, {
			mnemonic: phrase,
			apiToken: 'd'.repeat(64)
		});
		assert.equal(env.BEIGNET_RECOVERY_MODE, 'quorum');
		assert.equal(env.BEIGNET_RECOVERY_GUARDIANS, undefined);

		manager.recoveryAvailable = () => true;
		const kept = manager._normalizeRecovery(undefined, manager.registry.get(id).recovery, undefined, undefined);
		assert.equal(kept.hasGuardianAuth, true);
		assert.throws(
			() =>
				manager._normalizeRecovery('quorum', manager.registry.get(id).recovery, undefined, [
					`${'11'.repeat(32)}@https://new1.example`,
					`${'22'.repeat(32)}@https://new2.example`,
					`${'33'.repeat(32)}@https://new3.example`
				]),
			(err) => err.code === 'GUARDIANS_PINNED'
		);
	} finally {
		if (prevDataDir === undefined) delete process.env.DATA_DIR;
		else process.env.DATA_DIR = prevDataDir;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('Desktop CloudBackupStore syncs seed-encrypted CHICORYSEED1 archive to a synced cloud folder without extra passwords', async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chicory-desktop-cloud-'));
	const syncDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chicory-desktop-icloud-'));
	try {
		const { CloudBackupStore } = require('./cloud-backup');
		const seedBackup = require('./seed-backup');
		const phrase = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
		const store = new CloudBackupStore(dir);
		const configured = store.configure({
			enabled: true,
			provider: 'folder',
			folderPath: syncDir,
			autoSync: true
		});
		assert.equal(configured.enabled, true);
		assert.equal(configured.provider, 'folder');
		assert.equal(configured.encryption, 'seed-derived');

		const filename = seedBackup.cloudFilenameForWallet(phrase, 'mainnet');
		const sealed = seedBackup.sealSeedBackup(
			{
				kind: seedBackup.KIND,
				format: seedBackup.FORMAT,
				createdAt: '2026-12-23T12:00:00.000Z',
				wallet: { id: 'w-desk', name: 'Desktop', network: 'mainnet', scb: 'beignet-scb-v1:desk' }
			},
			phrase
		);
		const synced = await store.uploadFiles([{ filename, archive: sealed }]);
		assert.equal(synced.lastWalletCount, 1);
		assert.ok(synced.lastSyncAt);

		const restoredBytes = await store.downloadFile(filename);
		const opened = seedBackup.openSeedBackup(restoredBytes, phrase);
		assert.equal(opened.wallet.id, 'w-desk');
		assert.equal(opened.wallet.scb, 'beignet-scb-v1:desk');
		assert.equal(opened.wallet.mnemonic, undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(syncDir, { recursive: true, force: true });
	}
});
