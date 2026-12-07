'use strict';

// Run against the packaged engine, or set BEIGNET_ROOT to another compiled
// engine directory. Use Beignet's actual freeze list and funding provider.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { installEarlyFundingRecovery } = require('./early-funding.cjs');
const root = process.env.BEIGNET_ROOT || path.join(__dirname, '../.runtime/engine/node_modules/beignet');
const engine = createRequire(path.resolve(root, 'package.json'));
const bitcoin = engine('bitcoinjs-lib');
const { WalletFundingProvider } = engine('./dist/lightning/wallet/wallet-funding-provider.js');
const { CoinControl } = engine('./dist/wallet/coin-control.js');
const peer = '02' + '11'.repeat(32);
const hash = script => bitcoin.crypto.sha256(script).reverse().toString('hex');

function transaction(parents, value, seed) {
  const tx = new bitcoin.Transaction();
  if (!parents.length) tx.addInput(Buffer.alloc(32, seed), 1);
  for (const p of parents) tx.addInput(p.getHash(), 0);
  tx.ins.forEach((_, i) => tx.setWitness(i, [Buffer.alloc(64, seed)]));
  tx.addOutput(Buffer.concat([Buffer.from('0014', 'hex'), Buffer.alloc(20, seed)]), value);
  return tx;
}

function fixture(t, version = 1, onlyPending = false) {
  const source = transaction([], 51_000, 1);
  const small = transaction([], 10_000, 2);
  const large = transaction([source], 50_000, 3);
  const unused = transaction([], 2_000, 4);
  const remote = transaction([], 5_000, 5);
  const parents = onlyPending ? [large] : version === 2 ? [large, remote, small] : [small, large];
  const child = transaction(parents, onlyPending ? 49_000 : 59_000, 6);
  const id = child.getId();
  const internal = child.getHash().toString('hex');
  const coin = (tx, height) => ({
    tx_hash: tx.getId(), tx_pos: 0, height,
    value: tx.outs[0].value, scriptHash: hash(tx.outs[0].script)
  });
  const data = { utxos: [coin(small, 55), coin(large, 0), coin(unused, 35)], blacklistedUtxos: [] };
  if (onlyPending) data.utxos = [coin(large, 0)];
  const backing = {
    data,
    saveWalletData: async () => ({ isErr: () => false }),
    getBalance: () => data.utxos.reduce((n, u) => n + u.value, 0)
  };
  const wallet = new CoinControl({ wallet: backing });
  wallet.listUtxos = () => data.utxos;
  const db = new Map();
  const storage = { loadMetadata: k => db.get(k), saveMetadata: (k, v) => db.set(k, v) };
  const state = {
    temporaryChannelId: Buffer.alloc(32, 7), channelId: Buffer.alloc(32, 8),
    role: 'OPENER', state: 'AWAITING_FUNDING_CONFIRMED', minimumDepth: 3,
    fundingVersion: version, fundingTxid: child.getHash(), fundingOutputIndex: 0,
    remoteCommitmentSignature: Buffer.alloc(64, 1),
    v2InFlight: version === 2 ? { fullySigned: true, fundingTxHex: child.toHex() } : undefined,
    pendingFundingTxHex: child.toHex()
  };
  const channel = { getFullState: () => state, isFundingKnownOnChain: () => !!state.confirmed };
  const channels = [];
  const pending = new Map([[internal, { txHex: child.toHex(), phase: 'authorized' }]]);
  const known = new Map([source, small, large, child].map(tx => [tx.getId(), tx]));
  const histories = new Map();
  function index(tx, height, script = tx.outs[0].script) {
    known.set(tx.getId(), tx);
    histories.set(hash(script), [{ txid: tx.getId(), height }]);
  }
  index(large, 0);
  index(child, -1);
  const backend = {
    async getTransaction(txid) {
      if (!known.has(txid)) throw new Error('No hex data for transaction ' + txid);
      return known.get(txid).toBuffer();
    },
    async getScriptHashHistory(sh) { return histories.get(sh) || []; },
    async listUnspent(sh) {
      return data.utxos.filter(u => u.scriptHash === sh).map(u => ({
        txid: u.tx_hash, outputIndex: u.tx_pos, valueSat: u.value, height: u.height
      }));
    },
    async getTransactionMerkleProof(_, height) { return { blockHeight: height, txIndex: 1 }; }
  };
  const events = [];
  const released = [];
  const f = {
    data, state, child, small, large, unused, source, remote, wallet, backing, db, storage, events, released, backend,
    known, channels, pending, index, id, internal,
    frozen: tx => wallet.isUtxoFrozen(tx.getId(), 0),
    drop() {
      for (const tx of [large, child]) {
        known.delete(tx.getId());
        histories.delete(hash(tx.outs[0].script));
      }
      data.utxos = onlyPending ? [] : [coin(small, 55)];
    },
    restart() {
      f.api?.close();
      const node = f.node = {
        storage, currentBlockHeight: 100, _chainBackend: backend, pendingFundingTxs: pending,
        channelManager: { listChannels: () => channels, getPeerForChannel: () => peer },
        fundingProvider: new WalletFundingProvider(wallet),
        openChannel() { channels.push(channel); return channel; },
        quarantineMissingFunding() { events.push('quarantine'); },
        liftFundingMissingHold() { events.push('lift'); },
        broadcastPendingFundingTx() { events.push('broadcast'); },
        disposeMissingFunding() { events.push('retry'); },
        renewTransactionPledges() { events.push('renew'); },
        releaseFundingTxPledges() { events.push('release'); },
        voidMissingFundingChannel() {
          node.releaseFundingTxPledges(child.toHex());
          events.push('void');
          channels.length = 0;
          pending.delete(internal);
          return true;
        },
        emitStructuredLog(_, name, detail) { events.push([name, detail]); }
      };
      f.api = installEarlyFundingRecovery({ node, wallet, emit(name, payload) {
        released.push([name, payload]);
      } }, bitcoin);
    },
    async open() {
      const info = { channelId: state.temporaryChannelId.toString('hex') };
      const result = f.api.open(peer, () => {
        assert.equal(db.size, 1);
        channels.push(channel);
        return version === 2 ? info : channel;
      });
      assert.equal(result, version === 2 ? info : channel);
      await f.node.fundingProvider.pledgeTransactionInputs(child.toHex());
      assert.equal(await f.api.check(), true);
      assert.equal(f.frozen(small), !onlyPending);
      assert.ok(f.frozen(large));
    }
  };
  f.restart();
  t.after(() => f.api.close());
  return f;
}

for (const version of [1, 2]) {
  test('v' + version + ' dropped 50k restores 10k and keeps the signed opening recoverable across restart', async t => {
    const f = fixture(t, version);
    await f.open();
    await f.wallet.freezeUtxo({ txid: f.unused.getId(), vout: 0, tag: 'funding-pledge' });
    f.drop();
    f.restart();
    assert.equal(await f.api.check(), false);
    assert.equal(f.wallet.getBalanceBreakdown().spendable, 10_000);
    assert.equal(f.frozen(f.small), false);
    assert.equal(f.frozen(f.large), false);
    assert.equal(f.frozen(f.unused), true);
    assert.equal(f.channels.length, 1);
    assert.equal(f.pending.has(f.internal), true);
    f.restart();
    await f.api.check();
    assert.deepEqual(f.released, [['channel:funding-released', { channelId: f.state.channelId.toString('hex') }]]);
    assert.ok(f.api.isDormant(f.state.channelId));
    assert.ok(f.api.isDormant(f.state.channelId.toString('hex')));
    f.node.renewTransactionPledges(f.child.toHex());
    f.node.broadcastPendingFundingTx(f.internal);
    f.node.disposeMissingFunding(f.state.channelId, f.id);
    f.node.releaseFundingTxPledges(f.child.toHex());
    assert.deepEqual(f.events, ['quarantine']);
    f.node.broadcastPendingFundingTx(f.large.getHash().toString('hex'));
    assert.equal(f.events.at(-1), 'broadcast');
    f.index(f.large, 0);
    f.index(f.child, -1);
    assert.equal(await f.api.check(), true);
    assert.equal(f.api.isDormant(f.state.channelId), false);
    assert.equal(f.frozen(f.small), true);
    assert.equal(f.events.at(-1), 'lift');
    f.node.broadcastPendingFundingTx(f.internal);
    assert.equal(f.events.at(-1), 'broadcast');
    f.state.confirmed = true;
    assert.equal(await f.api.check(), false);
  });
}

test('a replacement releases 10k immediately and a deep conflict leaves the original watch intact', async t => {
  const f = fixture(t);
  await f.open();
  f.drop();
  const replacement = transaction([f.source], 49_500, 9);
  f.index(replacement, 0, f.source.outs[0].script);
  assert.equal(await f.api.check(), false);
  assert.equal(f.frozen(f.small), false);
  assert.equal(f.channels.length, 1);
  const next = transaction([f.small, replacement], 59_000, 10);
  await f.node.fundingProvider.pledgeTransactionInputs(next.toHex());
  f.pending.set(next.getHash().toString('hex'), { txHex: next.toHex(), phase: 'authorized' });
  f.index(replacement, 96, f.source.outs[0].script);
  await f.api.check();
  assert.equal(f.channels.length, 1);
  f.node.currentBlockHeight++;
  await f.api.check();
  assert.equal(f.channels.length, 1);
  assert.deepEqual(f.events, ['quarantine']);
  f.node.releaseFundingTxPledges(f.child.toHex());
  assert.ok(!f.events.includes('release'));
  assert.equal(f.frozen(f.small), true);
  assert.equal(f.pending.size, 2);
  assert.ok(f.api.isDormant(f.state.channelId));
});

for (const version of [1, 2]) {
  test('v' + version + ' poll before peer commitment, disconnect and restart allow a fresh open', async t => {
    const f = fixture(t, version);
    f.state.state = version === 1 ? 'SENT_FUNDING_CREATED' : 'AWAITING_TX_SIGNATURES';
    f.state.remoteCommitmentSignature = null;
    if (version === 2) f.state.v2InFlight.fullySigned = false;
    f.pending.get(f.internal).phase = 'candidate';
    await f.open();
    assert.equal(await f.api.check(true), true);
    assert.equal(JSON.parse([...f.db.values()][0])[0].txid, undefined);
    // Beignet discards this opening and releases its own selection on disconnect.
    f.channels.length = 0;
    f.pending.clear();
    await f.node.fundingProvider.releaseInputPledges([f.small, f.large].map(tx => ({ txid: tx.getId(), vout: 0 })));
    f.restart();
    assert.equal(await f.api.check(), false);
    assert.deepEqual(f.released, []);
    assert.deepEqual(JSON.parse([...f.db.values()][0]), []);
    await f.open();
  });
}

test('v2 peer commitment alone cannot bind an incomplete witness exchange', async t => {
  const f = fixture(t, 2);
  f.state.v2InFlight.fullySigned = false;
  await f.open();
  assert.equal(JSON.parse([...f.db.values()][0])[0].txid, undefined);
  f.state.v2InFlight.fullySigned = true;
  await f.api.check();
  assert.equal(JSON.parse([...f.db.values()][0])[0].txid, f.id);
});

test('selection receives only the temporary opening’s original inputs and never later deposits', async t => {
  const f = fixture(t);
  const initial = f.data.utxos.map(c => c.tx_hash + ':' + c.tx_pos).sort();
  const temp = f.state.temporaryChannelId;
  const { openingInputs } = f.node.fundingProvider;
  assert.deepEqual(openingInputs(temp, true), f.data.utxos.filter(c => c.height > 0)
    .map(c => c.tx_hash + ':' + c.tx_pos).sort());
  assert.equal(openingInputs(temp), undefined);
  f.api.open(peer, () => {
    assert.deepEqual(openingInputs(temp), initial);
    f.channels.push({ getFullState: () => f.state, isFundingKnownOnChain: () => false });
    return { channelId: temp.toString('hex') };
  });
  f.data.utxos.push({ ...f.data.utxos[0], tx_hash: 'ab'.repeat(32) });
  assert.deepEqual(openingInputs(temp.toString('hex')), initial);
  assert.deepEqual(openingInputs(temp), initial);
  assert.equal(openingInputs(Buffer.alloc(32, 99)), undefined);
  await f.api.check();
  assert.equal(openingInputs(temp), undefined);
});

test('a newer negotiation retains its 10k reservation across an old child’s return and second drop', async t => {
  const f = fixture(t, 2);
  await f.open();
  f.drop();
  assert.equal(await f.api.check(), false);
  const provider = f.node.fundingProvider;
  await provider.runSelection(() => provider.pledgeOrThrow(f.small.getId(), 0));
  const newer = f.wallet.listFrozenUtxos().find(c => c.tx_hash === f.small.getId());
  assert.ok(newer);
  f.index(f.large, 0);
  f.index(f.child, -1);
  assert.equal(await f.api.check(), true);
  f.drop();
  f.restart();
  assert.equal(await f.api.check(), false);
  assert.equal(f.wallet.listFrozenUtxos().find(c => c.tx_hash === f.small.getId()), newer);
  assert.ok(f.node.fundingProvider.pledged.has(f.small.getId() + ':0'));
});

test('a selection queued ahead of release can replace the original pledge before the old transaction retires', async t => {
  const f = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.open();
  f.drop();
  const provider = f.node.fundingProvider;
  const outpoint = { txid: f.small.getId(), vout: 0 };
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; });
  let ready;
  const releaseQueued = new Promise(resolve => { ready = resolve; });
  const original = f.node.quarantineMissingFunding;
  f.node.quarantineMissingFunding = () => { original(); ready(); };
  const selection = provider.runSelection(async () => {
    await wait;
    assert.ok(await provider.releasePledge(outpoint.txid, 0));
    now += 1000;
    await provider.pledgeOrThrow(outpoint.txid, 0);
  });
  const check = f.api.check();
  await releaseQueued;
  unblock();
  await selection;
  assert.equal(await check, false);
  assert.equal(f.frozen(f.small), true);
  assert.equal(f.frozen(f.large), false);
  assert.equal(f.wallet.listFrozenUtxos().find(c => c.tx_hash === outpoint.txid).frozenAt, now);
});

test('empty histories, a transport failure and a missing child alone never release a pledge', async t => {
  const f = fixture(t);
  await f.open();
  f.backend.getScriptHashHistory = async () => [];
  f.known.delete(f.id);
  assert.equal(await f.api.check(), true);
  f.drop();
  const lookup = f.backend.getTransaction;
  f.backend.getTransaction = async id => {
    const error = new Error('No hex data for transaction ' + id);
    error.name = 'ChainBackendUnavailableError';
    throw error;
  };
  assert.equal(await f.api.check(), true);
  f.backend.getTransaction = lookup;
  f.backend.listUnspent = async () => [];
  assert.equal(await f.api.check(), true);
  assert.equal(f.frozen(f.small), true);
  assert.equal(f.api.isDormant(f.state.channelId), false);
});

test('another retained funding and a manual freeze keep their coins', async t => {
  const f = fixture(t);
  await f.open();
  const other = transaction([f.small], 9_000, 11);
  f.pending.set(other.getHash().toString('hex'), { txHex: other.toHex() });
  await f.wallet.freezeUtxo({ txid: f.large.getId(), vout: 0 });
  f.drop();
  await f.api.check();
  assert.ok(f.frozen(f.small) && f.frozen(f.large));
  assert.ok(f.api.isDormant(f.state.channelId));
});

test('a storage failure prevents opening or releasing, and failed unfreeze is retried', async t => {
  const f = fixture(t);
  const save = f.storage.saveMetadata;
  f.storage.saveMetadata = () => {};
  assert.throws(() => f.api.open(peer, () => assert.fail('started')), /persist/);
  f.storage.saveMetadata = save;
  await f.open();
  f.drop();
  f.storage.saveMetadata = () => {};
  assert.equal(await f.api.check(), true);
  assert.equal(f.frozen(f.small), true);
  f.storage.saveMetadata = save;
  const write = f.backing.saveWalletData;
  f.backing.saveWalletData = async () => ({ isErr: () => true, error: new Error('disk full') });
  assert.equal(await f.api.check(), true);
  assert.equal(f.frozen(f.small), true);
  assert.deepEqual(f.released, []);
  f.backing.saveWalletData = write;
  assert.equal(await f.api.check(), false);
  assert.equal(f.frozen(f.small), false);
  assert.equal(f.released.length, 1);
});

test('an opening that throws before making a channel can be retried', async t => {
  const f = fixture(t);
  assert.throws(() => f.api.open(peer, () => { throw new Error('peer offline'); }), /peer offline/);
  assert.equal(await f.api.check(), false);
  await f.open();
});

test('a late confirmation during the chain lookup wins over stale absence', async t => {
  const f = fixture(t);
  await f.open();
  f.drop();
  const lookup = f.backend.getTransaction;
  f.backend.getTransaction = async id => {
    if (id === f.id) f.state.confirmed = true;
    return lookup(id);
  };
  await f.api.check();
  assert.equal(f.frozen(f.small), true);
  assert.equal(f.api.isDormant(f.state.channelId), false);
  assert.equal(f.channels.length, 1);
});

test('an all-pending eviction requires separate healthy tip checks and resets on a failed read', async t => {
  const f = fixture(t, 1, true);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const accepted = 'ab'.repeat(80);
  let serverTip = accepted;
  f.backend.electrum = {
    connectedToElectrum: true,
    getBlockHeader: () => ({ height: 100, hex: accepted }),
    getBlockHex: async () => ({ isErr: () => false, value: serverTip })
  };
  await f.open();
  f.drop();
  assert.equal(await f.api.check(), true);
  now += 6000;
  serverTip = 'cd'.repeat(80);
  assert.equal(await f.api.check(), true);
  serverTip = accepted;
  now += 6000;
  assert.equal(await f.api.check(), true);
  assert.ok(f.frozen(f.large));
  now += 6000;
  assert.equal(await f.api.check(), false);
  assert.ok(!f.frozen(f.large));
  assert.ok(f.api.isDormant(f.state.channelId));
  assert.equal(f.channels.length, 1);
});

test('zero-conf opens, splices and superseded attempts do not qualify for release', async t => {
  for (const guard of [{ zeroConfEnabled: true }, { minimumDepth: 0 }, { spliceInFlight: {} },
    { v2PreviousAttempts: [{}] }, { leaseExpiry: 111 }]) {
    const f = fixture(t, 2);
    await f.open();
    Object.assign(f.state, guard);
    f.drop();
    assert.equal(await f.api.check(), true);
    assert.ok(f.frozen(f.small));
    assert.ok(!f.api.isDormant(f.state.channelId));
  }
});

test('a pending deposit cannot enter an ordinary confirmed max open during peer acceptance', t => {
  const f = fixture(t);
  const [pending] = f.data.utxos.splice(1, 1);
  const before = f.data.utxos.map(c => c.tx_hash + ':' + c.tx_pos).sort();
  f.node.openChannel(peer, 10_000n, undefined, 2, true, false);
  f.data.utxos.push(pending);
  const { openingInputs } = f.node.fundingProvider;
  assert.deepEqual(openingInputs(f.state.temporaryChannelId), before);
  assert.equal(f.db.size, 0);
});
