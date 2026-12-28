import assert from 'node:assert/strict';
import test from 'node:test';
import { UmbrelWalletClient } from './walletClient.ts';

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const PRIMARY = '02' + '11'.repeat(32) + '@primary.example:9735';
const GUARDIANS = [
  `${'aa'.repeat(32)}@https://g1.example`,
  `${'bb'.repeat(32)}@https://g2.example`,
  `${'cc'.repeat(32)}@bolt8://${'02' + '22'.repeat(32)}@g3.example:9735`,
];

function jsonResponse(result: unknown) {
  return new Response(JSON.stringify({ ok: true, result }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('createWallet routes recoveryAutoApply and quorum guardians through /api/wallets/import on desktop', async () => {
  const seen: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method || 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    seen.push({ path, method, body });
    return jsonResponse({
      record: {
        id: 'w-restored',
        name: 'Restored',
        network: 'regtest',
        status: 'running',
        healthy: true,
        lfbw: { enabled: true, primaryUri: PRIMARY },
      },
    });
  };

  const client = new UmbrelWalletClient({ fetch: fakeFetch });
  await client.createWallet({
    name: 'Restored',
    network: 'regtest',
    primaryUri: PRIMARY,
    mnemonic: PHRASE,
    recoveryAutoApply: true,
  });

  assert.equal(seen[0].path, '/api/wallets/import');
  assert.equal(seen[0].body.recoveryMode, 'peer-storage');
  assert.equal(seen[0].body.recoveryAutoApply, true);

  await client.createWallet({
    name: 'Quorum Restored',
    network: 'regtest',
    primaryUri: PRIMARY,
    mnemonic: PHRASE,
    recoveryMode: 'quorum',
    recoveryGuardians: GUARDIANS,
  });

  assert.equal(seen[1].path, '/api/wallets/import');
  assert.equal(seen[1].body.recoveryMode, 'quorum');
  assert.deepEqual(seen[1].body.recoveryGuardians, GUARDIANS);
  assert.equal(seen[1].body.recoveryAutoApply, undefined);
});

test('desktop recovery adapter adopts capsule guardians, runs guardian restore, and closes held channels to self', async () => {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method || 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });

    if (path.endsWith('/api/channel/close-quote')) {
      return jsonResponse({ amountSats: 149400, feeSats: 600, networkFeeSats: 600, feeEstimated: true });
    }
    if (path.endsWith('/api/channel/close')) {
      return jsonResponse({ txid: 'ee'.repeat(32) });
    }
    if (path.endsWith('/api/recovery/restore')) {
      return jsonResponse({ exact: true, framesApplied: 9, guardiansRepaired: 0, epoch: '2' });
    }
    return jsonResponse({ ok: true });
  };

  const client = new UmbrelWalletClient({ walletId: 'w-desk', fetch: fakeFetch });
  const restored = await client.adoptAndRestoreCapsuleGuardians('quorum');
  assert.equal(calls[0].path, '/api/wallets/w-desk/recovery/adopt-capsule-guardians');
  assert.deepEqual(calls[0].body, { mode: 'quorum' });
  assert.equal(restored.exact, true);
  assert.equal(calls[1].path, '/wallets/w-desk/api/recovery/restore');
  assert.deepEqual(calls[1].body, { confirm: true });

  const quote = await client.quoteSelfClose('cd'.repeat(32));
  assert.equal(quote.payoutSats, 149400);
  assert.equal(quote.feeSats, 600);
  assert.equal(quote.localSats, 150000);
  assert.deepEqual(calls[2].body, {
    channelId: 'cd'.repeat(32),
    acceptStaleStateRisk: true,
  });

  const closed = await client.executeSelfClose('cd'.repeat(32));
  assert.equal(closed.txid, 'ee'.repeat(32));
  assert.deepEqual(calls[3].body, {
    channelId: 'cd'.repeat(32),
    acceptStaleStateRisk: true,
  });
});

const HELD_CHANNEL = 'ef'.repeat(32);
const onHold = { channelId: HELD_CHANNEL, state: 'NORMAL', fundingConflict: { spliceTxid: '11'.repeat(32), exit: 'earlier-funding-close' } };
const GONE = Symbol('gone');
const answers = (rows: unknown, close?: () => Response, ...later: unknown[]) => {
  const calls: Array<{ path: string; method: string; body: unknown }> = [];
  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    const path = String(input);
    calls.push({ path, method: init?.method || 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    if (path.endsWith('/api/channels')) {
      const now = rows;
      if (later.length) rows = later.shift();
      if (now === GONE) throw new TypeError('fetch failed');
      return jsonResponse(now);
    }
    if (path.endsWith('/api/fees/estimates')) return jsonResponse({ fast: 12, normal: 5, slow: 2, minimum: 1 });
    if (path.endsWith('/api/channel/forceclose')) return close ? close() : jsonResponse({ forceClosed: true, commitmentTxid: 'ee'.repeat(32) });
    return jsonResponse({});
  };
  return { calls, client: new UmbrelWalletClient({ walletId: 'w-1', fetch: fakeFetch }) };
};

test('a force close is estimated from the channel and the rates of the network, and started without waiving a risk', async () => {
  const channel = { ...onHold, isOpener: true, isAnchor: true, feeratePerKw: 2_500 };
  const { client, calls } = answers([{ channelId: 'ab'.repeat(32), isOpener: false }, channel]);
  assert.deepEqual(await client.quoteForceClose(HELD_CHANNEL), {
    channelId: HELD_CHANNEL, feeSats: 5 * 121 + 2_810 + 660, delayBlocks: null,
  });
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`).sort(), [
    'GET /wallets/w-1/api/channels', 'GET /wallets/w-1/api/fees/estimates',
  ]);
  calls.length = 0;
  assert.deepEqual(await client.executeForceClose(HELD_CHANNEL), { txid: 'ee'.repeat(32) });
  assert.deepEqual(calls, [
    { path: '/wallets/w-1/api/channels', method: 'GET', body: undefined },
    { path: '/wallets/w-1/api/channel/forceclose', method: 'POST', body: { channelId: HELD_CHANNEL } },
  ]);
});

test('the one who did not open the channel pays for the claim only, and a delay that the engine tells is used', async () => {
  const quote = (row: object) => answers([{ channelId: HELD_CHANNEL, ...row }]).client.quoteForceClose(HELD_CHANNEL);
  assert.equal((await quote({ isOpener: false, isAnchor: true, feeratePerKw: 2_500 })).feeSats, 5 * 121);
  assert.equal((await quote({ isOpener: true, isAnchor: false, feeratePerKw: 1_000 })).feeSats, 5 * 121 + 724);
  assert.equal((await quote({ isOpener: false, toSelfDelay: 288 })).delayBlocks, 288);
  assert.equal((await quote({})).feeSats, null);
  assert.equal((await quote({ isOpener: true, isAnchor: true })).feeSats, null);
  assert.deepEqual(await answers([]).client.quoteForceClose(HELD_CHANNEL), { channelId: HELD_CHANNEL, feeSats: null, delayBlocks: null });
});

test('a force close that the engine refuses is an error, however it says so', async () => {
  const refused = () => new Response(JSON.stringify({ ok: false, error: { code: 'FORCE_CLOSE_FAILED', message: 'a later commitment was signed after the adoption' } }), { status: 400 });
  await assert.rejects(() => answers([onHold], refused).client.executeForceClose(HELD_CHANNEL),
    { code: 'FORCE_CLOSE_FAILED', message: 'a later commitment was signed after the adoption' });
  await assert.rejects(() => answers([onHold], () => jsonResponse({ forceClosed: false })).client.executeForceClose(HELD_CHANNEL), { code: 'FORCE_CLOSE_FAILED' });
});

test('a channel is closed only while it is still on hold, whatever is on screen', async () => {
  const { fundingConflict: _lifted, ...good } = onHold;
  for (const rows of [[good], [], GONE]) {
    const { client, calls } = answers(rows);
    await assert.rejects(() => client.executeForceClose(HELD_CHANNEL), { code: 'FORCE_CLOSE_FAILED' });
    assert.ok(!calls.some(c => c.method === 'POST'), 'nothing is asked for');
  }
});

test('when the answer to a force close is lost, the channel itself says whether it started', async () => {
  const lost = () => { throw new TypeError('fetch failed'); };
  const { client, calls } = answers([onHold], lost, [{ ...onHold, state: 'FORCE_CLOSED' }]);
  assert.deepEqual(await client.executeForceClose(HELD_CHANNEL), { txid: undefined });
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  for (const after of [[onHold], GONE])
    await assert.rejects(() => answers([onHold], lost, after).client.executeForceClose(HELD_CHANNEL), { code: 'RESULT_UNCERTAIN' });
});
