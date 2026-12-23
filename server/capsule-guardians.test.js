'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('adoptCapsuleGuardians switches wallet to quorum mode and keeps auth credentials in config.json out of env', async () => {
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

		const cfg = JSON.parse(fs.readFileSync(path.join(p.data, 'config.json'), 'utf8'));
		assert.equal(cfg.recoveryGuardians[0].auth.token, 'tok-desktop-1');

		const env = manager._daemonEnv(manager.registry.get(id), p, {
			mnemonic: phrase,
			apiToken: 'd'.repeat(64)
		});
		assert.equal(env.BEIGNET_RECOVERY_MODE, 'quorum');
		assert.equal(env.BEIGNET_RECOVERY_GUARDIANS, undefined);
	} finally {
		if (prevDataDir === undefined) delete process.env.DATA_DIR;
		else process.env.DATA_DIR = prevDataDir;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
