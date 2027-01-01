'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { payments, networks } = require('bitcoinjs-lib');

async function fixture(t, version = '0.47.15') {
  const patch = await import('../scripts/apply-engine-patches.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chicory-engine-patch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'dist/cli'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'beignet', version }));
  fs.writeFileSync(path.join(dir, 'dist/cli/beignet-node.js'), `${patch.ORIGINAL_METHOD}\n${patch.ORIGINAL_ZERO_RESERVE}`);
  fs.writeFileSync(path.join(dir, 'dist/cli/daemon.js'), 'const address = await node.getNewAddress();\nreturn success({ address });\nreturn success({ address, bip21: uri.value });');
  const { nodeEdits, headerEdits } = await import('../scripts/engine-startup.mjs');
  const { earlyNodeEdits, earlyDaemonEdits, earlyRouteEdits } = await import('../scripts/engine-early-open.mjs');
  for (const [name, edits] of [['beignet-node.js', earlyNodeEdits], ['daemon.js', earlyDaemonEdits], ['routes.js', earlyRouteEdits]]) {
    fs.appendFileSync(path.join(dir, 'dist/cli', name), '\n' + edits.map(([before]) => before).join('\n'));
  }
  const { fundingEdits } = await import('../scripts/engine-funding-inputs.mjs');
  for (const [name, edits] of fundingEdits) {
    const file = path.join(dir, 'dist/lightning', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, edits.map(([before]) => before).join('\n'));
  }
  const startup = nodeEdits.map(([before]) => before).join('\n');
  const file = path.join(dir, 'dist/cli/beignet-node.js');
  fs.appendFileSync(file, '\n' + startup);
  fs.mkdirSync(path.join(dir, 'dist/lightning/chain'), { recursive: true });
  const backend = path.join(dir, 'dist/lightning/chain/electrum-backend.js');
  fs.writeFileSync(backend, headerEdits.map(([before]) => before).join('\n'));
  return { dir, patch, startup, file, backend, original: fs.readFileSync(file, 'utf8') };
}

test('a changed header retry leaves the node and daemon untouched', async t => {
  const { dir, patch, file, backend, original } = await fixture(t);
  const daemon = path.join(dir, 'dist/cli/daemon.js');
  const routes = fs.readFileSync(daemon, 'utf8');
  fs.writeFileSync(backend, fs.readFileSync(backend, 'utf8').replace('subscribeToHeaders(retry)', 'retry'));
  assert.throws(() => patch.patchEngine(dir), /startup patch. No files were changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.readFileSync(daemon, 'utf8'), routes);
});
test('the engine patch is version-checked, shape-checked and idempotent', async t => {
  const { dir, patch } = await fixture(t);
  assert.equal(patch.patchEngine(dir).changed, true);
  assert.match(fs.readFileSync(path.join(dir, 'dist/cli/daemon.js'), 'utf8'), /fresh: true/);
  const first = fs.readFileSync(path.join(dir, 'dist/cli/beignet-node.js'), 'utf8');
  assert.equal(patch.patchEngine(dir).changed, false);
  assert.equal(fs.readFileSync(path.join(dir, 'dist/cli/beignet-node.js'), 'utf8'), first);
  const other = await fixture(t, '0.36.1');
  assert.throws(() => patch.patchEngine(other.dir), /exactly Beignet/);
  const changed = await fixture(t);
  fs.writeFileSync(path.join(changed.dir, 'dist/cli/daemon.js'), 'changed source');
  assert.throws(() => patch.patchEngine(changed.dir), /No files were changed/);
  assert.equal(fs.readFileSync(changed.file, 'utf8'), changed.original);
  const source = await fixture(t); fs.mkdirSync(path.join(source.dir, '.git'));
  assert.throws(() => patch.patchEngine(source.dir), /source checkout/);
});
test('fresh addresses advance durably and wait for their exact subscription before acknowledgement', async () => {
  const { FRESH_METHOD } = await import('../scripts/apply-engine-patches.mjs');
  class WalletError extends Error { constructor(code, message) { super(message); this.code = code; } }
  const Node = vm.runInNewContext(`(class Node {${FRESH_METHOD}})`, { require, errors_1: { BeignetError: WalletError } });
  const node = new Node();
  const current = payments.p2wpkh({ hash: Buffer.alloc(20, 1), network: networks.regtest }).address;
  const fresh = payments.p2wpkh({ hash: Buffer.alloc(20, 2), network: networks.regtest }).address;
  const calls = []; let release;
  const subscription = new Promise(resolve => { release = resolve; });
  node.wallet = {
    fetchNextAvailableAddress: async () => ({ isErr: () => false, value: { addressIndex: { address: current } } }),
    generateNewReceiveAddress: async () => { calls.push('persisted'); return { isErr: () => false, value: { address: fresh } }; },
    electrum: { subscribeToAddresses: async value => { calls.push(value); return subscription; } },
  };
  node.getBitcoinNetwork = () => networks.regtest;
  let acknowledged = false;
  const pending = node.getFreshReceiveAddress().then(value => { acknowledged = true; return value; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls[0], 'persisted'); assert.equal(calls[1].scriptHashes[0].length, 64); assert.equal(acknowledged, false);
  release({ isErr: () => false });
  assert.equal(await pending, fresh);
  // While a payment arrives, the wallet can give the address that it has just named. That is no limit yet.
  let asked = 0;
  const named = times => async () => ({ isErr: () => false, value: { address: ++asked > times ? fresh : current } });
  for (const times of [1, 2]) {
    asked = 0;
    node.wallet.generateNewReceiveAddress = named(times);
    assert.equal(await node.getFreshReceiveAddress(), fresh);
    assert.equal(asked, times + 1);
  }
  asked = 0;
  node.wallet.generateNewReceiveAddress = named(Infinity);
  const watched = calls.length;
  await assert.rejects(node.getFreshReceiveAddress(), { code: 'RECEIVE_ADDRESS_LIMIT' });
  assert.deepEqual([asked, calls.length], [3, watched]);
  // What does not answer at all is not asked again.
  asked = 0;
  node.wallet.generateNewReceiveAddress = async () => { asked += 1; return { isErr: () => true, error: { message: 'gone' } }; };
  await assert.rejects(node.getFreshReceiveAddress(), { code: 'ADDRESS_FAILED', message: 'gone' });
  assert.equal(asked, 1);
});

test('an engine with the address patch of an earlier release is refused, since both methods would stand in it', async t => {
  const { dir, patch, file } = await fixture(t);
  patch.patchEngine(dir);
  const older = fs.readFileSync(file, 'utf8').replace('fresh-address-v2', 'fresh-address-v1').replace('let address;', 'let address; // older');
  fs.writeFileSync(file, older);
  assert.throws(() => patch.patchEngine(dir), /fresh-address patch\. No files were changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), older);
});

test('a desktop wallet accepts its primary reserve waiver and a primary keeps its role', async t => {
  const { dir, patch } = await fixture(t);
  assert.equal(patch.patchEngine(dir).changed, true);
  const node = fs.readFileSync(path.join(dir, 'dist/cli/beignet-node.js'), 'utf8');
  assert.equal(node.includes(patch.ORIGINAL_ZERO_RESERVE), false);
  assert.equal(node.split(patch.WALLET_ZERO_RESERVE).length, 2);
  const policy = opts => vm.runInNewContext(`({${patch.WALLET_ZERO_RESERVE}})`, { opts }).zeroReserve;
  assert.deepEqual({ ...policy({}) }, { role: 'wallet', advertise: true, waiveClientReserve: false });
  assert.deepEqual({ ...policy({ waiveClientReserve: false, jitReceive: { enabled: false } }) }, { role: 'wallet', advertise: true, waiveClientReserve: false });
  assert.deepEqual({ ...policy({ waiveClientReserve: true }) }, { role: 'primary', advertise: true, waiveClientReserve: true });
  assert.deepEqual({ ...policy({ jitReceive: { enabled: true } }) }, { role: 'primary', advertise: false, waiveClientReserve: false });
  assert.deepEqual({ ...policy({ assetConversion: true }) }, { role: 'primary', advertise: false, waiveClientReserve: false });
});
test('a fresh-address engine gains the new patches without modifying its fresh-address route', async t => {
  const { dir, patch, startup } = await fixture(t);
  const file = path.join(dir, 'dist/cli/beignet-node.js');
  // The runtimes built before the zero-reserve patch.
  fs.writeFileSync(file, `${patch.ORIGINAL_METHOD}${patch.FRESH_METHOD}\n${patch.ORIGINAL_ZERO_RESERVE}\n${startup}`);
  fs.writeFileSync(path.join(dir, 'dist/cli/daemon.js'), 'const address = body?.fresh === true ? await node.getFreshReceiveAddress() : await node.getNewAddress(); // chicory-host-fresh-address-v1\nreturn success({ address, ...(body?.fresh === true ? { fresh: true } : {}) });\nreturn success({ address, bip21: uri.value, ...(body?.fresh === true ? { fresh: true } : {}) });');
  const daemon = fs.readFileSync(path.join(dir, 'dist/cli/daemon.js'), 'utf8');
  const { earlyNodeEdits, earlyDaemonEdits } = await import('../scripts/engine-early-open.mjs');
  fs.appendFileSync(file, '\n' + earlyNodeEdits.map(([before]) => before).join('\n'));
  fs.appendFileSync(path.join(dir, 'dist/cli/daemon.js'), '\n' + earlyDaemonEdits.map(([before]) => before).join('\n'));
  assert.equal(patch.patchEngine(dir).changed, true);
  const patched = fs.readFileSync(file, 'utf8');
  assert.ok(patched.startsWith(`${patch.ORIGINAL_METHOD}${patch.FRESH_METHOD}\n${patch.WALLET_ZERO_RESERVE}\n`));
  assert.match(patched, /this\.startInitialWalletSync\(\)/);
  assert.equal(fs.readFileSync(path.join(dir, 'dist/cli/daemon.js'), 'utf8'), daemon + '\n' + earlyDaemonEdits.map(([, after]) => after).join('\n'));
  assert.equal(patch.patchEngine(dir).changed, false);
});
test('an unexpected zero-reserve shape changes no file', async t => {
  const { dir, patch } = await fixture(t);
  const file = path.join(dir, 'dist/cli/beignet-node.js');
  fs.writeFileSync(file, `${patch.ORIGINAL_METHOD}\nzeroReserve: { role: 'primary' },`);
  const daemon = fs.readFileSync(path.join(dir, 'dist/cli/daemon.js'), 'utf8');
  assert.throws(() => patch.patchEngine(dir), /zero-reserve patch. No files were changed/);
  assert.equal(fs.readFileSync(file, 'utf8'), `${patch.ORIGINAL_METHOD}\nzeroReserve: { role: 'primary' },`);
  assert.equal(fs.readFileSync(path.join(dir, 'dist/cli/daemon.js'), 'utf8'), daemon);
});

test('the tracked open is installed as one unit and refuses a partial patch', async t => {
  const { dir, file, patch } = await fixture(t);
  const helper = path.join(dir, 'dist/cli/early-funding.cjs');
  patch.patchEngine(dir);
  const source = fs.readFileSync(file, 'utf8');
  assert.match(source, /installEarlyFundingRecovery/);
  assert.match(source, /isDormant/);
  assert.equal(fs.readFileSync(helper, 'utf8'), fs.readFileSync(path.join(__dirname, '../scripts/early-funding.cjs'), 'utf8'));
  const daemon = path.join(dir, 'dist/cli/daemon.js');
  fs.writeFileSync(daemon, fs.readFileSync(daemon, 'utf8').replace('open-early', 'unexpected'));
  assert.throws(() => patch.patchEngine(dir), /early channel funding patch/);
  assert.equal(fs.readFileSync(file, 'utf8'), source);
});

test('recheck the inputs and home channel after dialing and require a tracked non-zero-conf sweep', async () => {
  const { earlyDaemonEdits } = await import('../scripts/engine-early-open.mjs');
  let active = false;
  const coins = [{ txid: 'a', vout: 0, height: 100 }, { txid: 'b', vout: 1, height: 0 }];
  const channels = [];
  const node = {
    earlyFunding: { check: async () => active },
    connectPeer: async () => {},
    listUtxos: () => coins,
    listChannels: () => channels,
    openChannel: (key, amount, opts) => ({ key, amount, ...opts })
  };
  const [[before, after]] = earlyDaemonEdits;
  const handlers = vm.runInNewContext('({' + after.slice(0, -before.length) + '})', { node, success: v => v, failure: code => code });
  const open = handlers['POST /channel/open-early'];
  const body = { pubkey: 'p', max: true, trusted: false, inputs: ['a:0', 'b:1'], satsPerVbyte: 2, amountSats: 59500 };
  assert.deepEqual({ ...await open(body) }, { key: 'p', amount: 59500, max: true, trusted: false, earlyFunding: true, satsPerVbyte: 2 });
  assert.equal(await open({ ...body, trusted: true }), 'INVALID_PARAMS');
  assert.equal(await open({ ...body, inputs: ['a:0'] }), 'STALE_FUNDING');
  active = true;
  assert.equal(await open(body), 'CHANNEL_PENDING');
  active = false;
  channels.push({ peerPubkey: 'p', state: 'OPENING' });
  assert.equal(await open(body), 'STALE_FUNDING');
  channels.pop();
  node.connectPeer = async () => { coins[1].frozen = true; };
  assert.equal(await open({ ...body, host: '127.0.0.1', port: 9001 }), 'STALE_FUNDING');
});

test('an unknown input selection implementation leaves the other files untouched', async t => {
  const { dir, patch, file, original } = await fixture(t);
  const provider = path.join(dir, 'dist/lightning/wallet/wallet-funding-provider.js');
  fs.writeFileSync(provider, 'unexpected funding provider');
  assert.throws(() => patch.patchEngine(dir), /funding input patch/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.existsSync(path.join(dir, 'dist/cli/early-funding.cjs')), false);
});
