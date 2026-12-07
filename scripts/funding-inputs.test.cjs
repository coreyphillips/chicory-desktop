'use strict';

// Run against a patched Beignet installation. Both host versions use the
// real provider, coin-control write queue and freeze ownership checks.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const root = process.env.BEIGNET_ROOT || path.join(__dirname, '../.runtime/engine/node_modules/beignet');
const engine = createRequire(path.resolve(root, 'package.json'));
const bitcoin = engine('bitcoinjs-lib');
const { err } = engine('./dist/utils/index.js');
const { getECPair } = engine('./dist/utils/ecc-apis.js');
const { WalletFundingProvider } = engine('./dist/lightning/wallet/wallet-funding-provider.js');
const { CoinControl } = engine('./dist/wallet/coin-control.js');
const network = bitcoin.networks.regtest;
const key = getECPair().makeRandom({ network });
const pubkey = Buffer.from(key.publicKey);
const receive = bitcoin.payments.p2wpkh({ pubkey, network });
const funding = bitcoin.payments.p2wsh({ hash: Buffer.alloc(32, 8), network });
const ok = value => ({ value, isErr: () => false });
const outpoint = u => u.tx_hash + ':' + u.tx_pos;

function fixture() {
  const previous = new Map();
  function deposit(seed, value, height, change) {
    const tx = new bitcoin.Transaction();
    tx.addInput(Buffer.alloc(32, seed), 0, 0xfffffffd);
    if (change) tx.addOutput(Buffer.from('51', 'hex'), change);
    const tx_pos = tx.addOutput(receive.output, value);
    const tx_hash = tx.getId();
    previous.set(tx_hash, tx.toHex());
    return { tx_hash, tx_pos, value, height, address: receive.address, path: 'm/0', publicKey: pubkey.toString('hex') };
  }
  const small = deposit(1, 10_000, 100);
  const pending = deposit(2, 50_000, 0, 20_000);
  // The same sender spends the same input and pays the same address, with
  // the same amount and output index. Only the change and txid differ.
  const replacement = deposit(2, 50_000, 0, 19_000);
  const extra = deposit(3, 30_000, 0);
  const data = { utxos: [small, pending], blacklistedUtxos: [] };
  const expected = data.utxos.map(outpoint).sort();
  const hooks = {};
  const wallet = new CoinControl({ wallet: {
    data, saveWalletData: async () => hooks.save?.() ?? ok(),
    getBalance: () => data.utxos.reduce((sum, u) => sum + u.value, 0)
  } });
  wallet.network = 'regtest';
  wallet.listUtxos = () => data.utxos;
  wallet.getPrivateKey = () => key.toWIF();
  wallet.getChangeAddress = async () => ok({ address: receive.address });
  wallet.electrum = {
    async getTransactions({ txHashes }) {
      const entries = txHashes.map(({ tx_hash }) => ({ result: { txid: tx_hash, hex: previous.get(tx_hash) } }));
      hooks.beforePledge?.();
      return ok({ data: entries });
    }
  };
  wallet.sendMax = async ({ address, broadcast }) => {
    assert.equal(address, funding.address);
    assert.equal(broadcast, false);
    const tx = new bitcoin.Transaction();
    let total = 0;
    for (const u of data.utxos) {
      if (wallet.isUtxoFrozen(u.tx_hash, u.tx_pos)) continue;
      tx.addInput(Buffer.from(u.tx_hash, 'hex').reverse(), u.tx_pos);
      total += u.value;
    }
    tx.addOutput(funding.output, total - 300);
    hooks.beforePledge?.();
    return ok(tx.toHex());
  };

  const provider = new WalletFundingProvider(wallet);
  async function fund(version, amount = 59_700n) {
    if (version === 1) {
      const { txHex } = await provider.buildFundingTransaction(funding.address, amount, 2, true, expected);
      return bitcoin.Transaction.fromHex(txHex).ins.map(i =>
        Buffer.from(i.hash).reverse().toString('hex') + ':' + i.index).sort();
    }
    const { inputs } = await provider.selectMaxDualFundingInputs(expected);
    return inputs.map(i => bitcoin.Transaction.fromBuffer(i.prevTx).getId() + ':' + i.prevOutputIndex).sort();
  }
  function assertReleased() {
    assert.deepEqual(wallet.listFrozenUtxos(), [], 'A rejected funding must leave no wallet freezes.');
    assert.equal(provider.quoteDualFundingMax(500).spendableSats, BigInt(wallet.getBalanceBreakdown().total),
      'No in-memory pledge may keep the returned coins out of the next selection.');
  }
  return { data, previous, small, pending, replacement, extra, hooks, expected, wallet, provider, fund, assertReleased };
}

for (const version of [1, 2]) {
  test('v' + version + ' funds the exact confirmed and pending outpoints and holds both', async () => {
    const f = fixture();
    assert.deepEqual(await f.fund(version), f.expected);
    assert.deepEqual(f.wallet.listFrozenUtxos().map(outpoint).sort(), f.expected);
  });

  for (const [reason, change] of [
    ['payment-preserving replacement', f => { f.data.utxos = [f.small, f.replacement]; }],
    ['missing deposit', f => { f.data.utxos = [f.small]; }],
    ['additional deposit', f => { f.data.utxos.push(f.extra); }],
    ['deposit lost while selecting inputs', f => {
      f.hooks.beforePledge = () => { f.data.utxos = [f.small]; };
    }]
  ]) {
    test('v' + version + ' releases any new pledges after input drift (' + reason + ')', async () => {
      const f = fixture();
      change(f);
      await assert.rejects(f.fund(version));
      f.assertReleased();
      delete f.hooks.beforePledge;
      f.data.utxos = [f.small, f.pending];
      assert.deepEqual(await f.fund(version), f.expected, 'The next attempt can immediately select both coins.');
    });
  }

  test('v' + version + ' leaves an intervening pledge owned by another funding intact', async () => {
    const f = fixture();
    const other = new bitcoin.Transaction();
    other.addInput(Buffer.from(f.small.tx_hash, 'hex').reverse(), f.small.tx_pos);
    other.addOutput(funding.output, 9_700);
    await f.provider.pledgeTransactionInputs(other.toHex());
    const reserved = f.wallet.listFrozenUtxos().map(u => ({ ...u }));
    assert.deepEqual(reserved.map(outpoint), [outpoint(f.small)]);
    await assert.rejects(f.fund(version));
    assert.deepEqual(f.wallet.listFrozenUtxos(), reserved);
    assert.equal(f.provider.quoteDualFundingMax(500).spendableSats, 50_000n);
  });

  test('v' + version + ' rolls back the first reservation if the second write fails', async () => {
    const f = fixture();
    let writes = 0;
    f.hooks.save = () => ++writes === 2 ? err('reservation write refused') : ok();
    await assert.rejects(f.fund(version), /reservation write refused/);
    assert.equal(writes, 3, 'The first reservation must be removed from storage.');
    f.assertReleased();
    assert.deepEqual(await f.fund(version), f.expected);
  });
}

test('v1 rejects a wrong funding amount without freezing even the expected inputs', async () => {
  const f = fixture();
  await assert.rejects(f.fund(1, 59_699n), /funding amount|funding output/i);
  f.assertReleased();
});

test('v2 checks the actual previous transaction even when the reported txid matches', async () => {
  const f = fixture();
  f.previous.set(f.pending.tx_hash, f.previous.get(f.replacement.tx_hash));
  await assert.rejects(f.fund(2), /funding inputs changed/i);
  f.assertReleased();
});
