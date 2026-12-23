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

    if (path.endsWith('/api/address?fresh=true')) {
      return jsonResponse({ address: 'bcrt1qdesktopreturn000000000000000000000' });
    }
    if (path.endsWith('/api/channel/close-quote')) {
      return jsonResponse({ localBalanceSats: 150000, feeSats: 600, payoutSats: 149400 });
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
  await client.adoptCapsuleGuardians('quorum');
  assert.equal(calls[0].path, '/api/wallets/w-desk/recovery/adopt-capsule-guardians');
  assert.deepEqual(calls[0].body, { mode: 'quorum' });

  const restored = await client.restoreFromGuardians();
  assert.equal(restored.exact, true);
  assert.deepEqual(calls[1].body, { confirm: true });

  const quote = await client.quoteSelfClose('cd'.repeat(32));
  assert.equal(quote.payoutSats, 149400);

  const closed = await client.executeSelfClose('cd'.repeat(32), quote.address);
  assert.equal(closed.txid, 'ee'.repeat(32));
});
