// Follow docs/regtest.md with a dedicated Compose project and manager.
// Start Compose with REGTEST_PERSIST_MEMPOOL=0. The evict and resurrect
// cases restart Bitcoin Core and Electrs. For a loopback manager, use the
// same fixed REGTEST_ELECTRUM_PORT for Compose and this script.
// Set REGTEST_MANAGER_URL, REGTEST_BITCOIN_CONTAINER and REGTEST_ELECTRS_CONTAINER.
// REGTEST_DEPOSIT_PRIMARY and REGTEST_DEPOSIT_CASE select a single mode or case.
// A full run needs 20 free wallet ports. Only one pair runs at a time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

const manager = new URL(process.env.REGTEST_MANAGER_URL ?? '');
// Desktop recognizes sibling wallets even when addressed by a URI.
// Keep the external primary in a second isolated manager.
const external = process.env.REGTEST_PRIMARY_MANAGER_URL ? new URL(process.env.REGTEST_PRIMARY_MANAGER_URL) : null;
const managers = new Map<string, URL>();
const bitcoin = process.env.REGTEST_BITCOIN_CONTAINER ?? '';
const electrs = process.env.REGTEST_ELECTRS_CONTAINER ?? '';
const loopbackPort = process.env.REGTEST_ELECTRUM_PORT;
const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206';
const miner = 'chicory-test';
const modes = external ? ['internal', 'uri'] : ['internal'];
const scenarios = ['success', 'cancel', 'replace', 'evict', 'resurrect'];
const restartsCore = (test: string) => test === 'evict' || test === 'resurrect';
const mode = process.env.REGTEST_DEPOSIT_PRIMARY;
const scenario = process.env.REGTEST_DEPOSIT_CASE;
assert.ok(!mode || modes.includes(mode));
assert.ok(!scenario || scenarios.includes(scenario));
assert.equal(manager.href, manager.origin + '/');
assert.equal(manager.protocol, 'http:');
assert.equal(manager.hostname, '127.0.0.1');
for (const name of [bitcoin, electrs]) assert.match(name, /^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/);

async function until<T>(label: string, read: () => Promise<T>, done: (value: T) => boolean, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await read();
      if (done(result)) return result;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await wait(750);
  }
  throw new Error('Timed out waiting for ' + label, { cause: lastError });
}

function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 45_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function core(walletName: string, method: string, ...params: unknown[]) {
  const answer = docker('exec', bitcoin, 'bitcoin-cli', '-datadir=/data', '-regtest',
    ...(walletName ? ['-rpcwallet=' + walletName] : []), method,
    ...params.map(value => typeof value === 'string' ? value : JSON.stringify(value)));
  try { return JSON.parse(answer); } catch { return answer; }
}
const rpc = (method: string, ...params: unknown[]) => core('', method, ...params);

function electrumTip() {
  const published = docker('port', electrs, '60401/tcp');
  assert.match(published, /^127\.0\.0\.1:\d+$/);
  if (loopbackPort) assert.equal(published, '127.0.0.1:' + loopbackPort);
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect(Number(published.split(':')[1]), '127.0.0.1');
    socket.setTimeout(5000, () => socket.destroy(new Error('Electrs timed out')));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(JSON.stringify({ id: 1, method: 'blockchain.headers.subscribe', params: [] }) + '\n'));
    let response = '';
    socket.on('data', bytes => {
      response += bytes.toString();
      if (!response.includes('\n')) return;
      socket.destroy();
      try {
        const header = Buffer.from(JSON.parse(response.split('\n')[0]).result.hex, 'hex');
        const hash = createHash('sha256').update(header).digest();
        resolve(createHash('sha256').update(hash).digest().reverse().toString('hex'));
      } catch (error) { reject(error); }
    });
  });
}

async function request(path: string, body?: unknown, base = manager) {
  const response = await fetch(new URL(path, base), {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000), redirect: 'error',
  });
  const packet = await response.json();
  if (!response.ok || packet.ok === false) throw new Error(packet.error?.message ?? 'HTTP ' + response.status);
  return packet.result;
}
const host = (id: string, action = '') => request('/api/wallets/' + id + action, action ? {} : undefined, managers.get(id));
const wallet = (id: string, path: string, body?: unknown) => request('/wallets/' + id + '/api/' + path, body, managers.get(id));
const ready = (id: string) => until('wallet setup', () => host(id),
  r => r.healthy && r.nodeId && (!r.lfbw?.enabled || r.lfbw.setup === 'ready'));

async function verifyChain() {
  const project = (name: string, service: string) => {
    const labels = JSON.parse(docker('inspect', '--format', '{{json .Config.Labels}}', name));
    assert.equal(labels['com.docker.compose.service'], service);
    assert.ok(labels['com.docker.compose.project']);
    return labels['com.docker.compose.project'];
  };
  assert.equal(project(bitcoin, 'bitcoin'), project(electrs, 'electrs'));
  assert.equal(rpc('getblockchaininfo').chain, 'regtest');
  assert.equal(rpc('getblockhash', 0), genesis);
  assert.ok(rpc('getblockcount') >= 101);
  const tip = rpc('getbestblockhash');
  await until('Electrs indexed the regtest tip', electrumTip, hash => hash === tip);
  await verifyManager(manager);
  if (external) {
    assert.notEqual(external.origin, manager.origin);
    await verifyManager(external);
  }
  if (!scenario || restartsCore(scenario)) {
    assert.match(docker('inspect', '--format', '{{json .Config.Cmd}}', bitcoin), /-persistmempool=0\b/);
  }
  if (!rpc('listwallets').includes(miner)) rpc('loadwallet', miner);
}

async function verifyManager(base: URL) {
  assert.equal(base.href, base.origin + '/');
  assert.equal(base.protocol, 'http:');
  assert.equal(base.hostname, '127.0.0.1');
  const config = await request('/api/config', undefined, base);
  assert.equal(config.defaultNetwork, 'regtest');
  assert.deepEqual(config.defaultElectrum, loopbackPort && config.defaultElectrum?.host === '127.0.0.1'
    ? { host: '127.0.0.1', port: Number(loopbackPort), tls: false }
    : { host: 'electrs', port: 60401, tls: false });
  const wallets = await request('/api/wallets', undefined, base);
  assert.ok(wallets.every((r: any) => r.network === 'regtest' && r.name.startsWith('Pending test ')),
    'Use a dedicated manager for pending deposit tests.');
}

async function evict(parent: string, funding: string) {
  // No competing spend. The signer was unloaded before broadcast, so Core
  // cannot add its transaction back on startup. Keep the same blocks and tip.
  assert.deepEqual(rpc('getrawmempool').sort(), [parent, funding].sort());
  const tip = rpc('getbestblockhash');
  docker('stop', electrs);
  try {
    rpc('stop');
    docker('wait', bitcoin);
    docker('start', bitcoin);
    await until('Bitcoin Core restart', async () => rpc('getbestblockhash'), hash => hash === tip);
  } finally {
    docker('start', electrs);
  }
  await verifyChain();
  assert.deepEqual(rpc('getrawmempool'), []);
}

type Outpoint = { txid: string; vout: number };
type Output = { n: number; value: number; scriptPubKey: { address: string } };
type FundingTransaction = { txid: string; vin: Outpoint[]; vout: Output[] };
function output(txid: string, address: string, sats: number): Outpoint {
  const tx = rpc('getrawtransaction', txid, true);
  const match = tx.vout.find((item: Output) => item.scriptPubKey.address === address);
  assert.ok(match);
  assert.equal(Math.round(match.value * 1e8), sats);
  return { txid, vout: match.n };
}
const key = (coin: Outpoint) => coin.txid + ':' + coin.vout;

async function deposits(id: string, label: string, reward: string) {
  const first = (await wallet(id, 'address/new', {})).address;
  const second = (await wallet(id, 'address/new', { fresh: true })).address;
  assert.notEqual(first, second);
  rpc('createwallet', label);
  try {
    const source = core(label, 'getnewaddress');
    const change = core(label, 'getnewaddress');
    const seed = core(miner, 'sendmany', '', { [first]: 0.0001, [source]: 0.001 });
    rpc('generatetoaddress', 1, reward);
    const small = output(seed, first, 10_000);
    const input = output(seed, source, 100_000);
    await waitForSmall(id, small);
    assert.deepEqual(await wallet(id, 'channels'), []);
    function sign(outputs: Record<string, number>) {
      const raw = rpc('createrawtransaction', [{ ...input, sequence: 0xfffffffd }], outputs);
      const signed = core(label, 'signrawtransactionwithwallet', raw);
      assert.equal(signed.complete, true);
      return signed.hex;
    }
    return {
      small, second,
      parent: sign({ [second]: 0.0005, [change]: 0.000495 }),
      replace: sign({ [second]: 0.0005, [change]: 0.0004 }),
      cancel: sign({ [change]: 0.0009 }),
    };
  } finally {
    rpc('unloadwallet', label, false);
  }
}

async function waitForSmall(id: string, small: Outpoint) {
  await until('the unfrozen confirmed 10,000 sat coin', () => wallet(id, 'utxos'),
    coins => coins.length === 1 && key(coins[0]) === key(small) &&
      coins[0].height > 0 && coins[0].valueSats === 10_000 && coins[0].frozen === false);
  await until('the original on-chain balance', () => wallet(id, 'balance'),
    balance => balance.onchain === 10_000 && balance.lightning === 0);
  assert.equal((await wallet(id, 'liquidity')).maxSendableSats, 0);
}

async function fundingFor(id: string, primary: string, small: Outpoint, deposit: Outpoint) {
  const tx = await until<FundingTransaction | null>('a funding transaction spending the deposit', async () => {
    const [spent] = rpc('gettxspendingprevout', [deposit]);
    return spent.spendingtxid ? rpc('getrawtransaction', spent.spendingtxid, true) : null;
  }, result => result !== null);
  assert.ok(tx);
  assert.deepEqual(rpc('getrawmempool').sort(), [deposit.txid, tx.txid].sort());
  const logs: string[] = await request('/api/wallets/' + id + '/logs');
  assert.ok(!logs.some(line => /dual-funded open|inbound purchase failed/.test(line)),
    'The manager must skip the inbound lease request even if the peer would refuse it.');
  assert.deepEqual(tx.vin.map(key).sort(), [key(small), key(deposit)].sort());
  assert.equal(tx.vout.length, 1, 'The open sweeps both coins with no change or lease output.');
  const fee = Math.round(rpc('getmempoolentry', tx.txid).fees.base * 1e8);
  const capacity = Math.round(tx.vout[0].value * 1e8);
  assert.equal(capacity + fee, 60_000);
  assert.ok(fee > 0 && capacity >= 20 * fee);
  for (const peer of [id, primary]) {
    const channels = await until('both peers see the pending funding', () => wallet(peer, 'channels'),
      rows => rows.some((row: any) => row.fundingTxid === tx.txid));
    const [pending] = channels.filter((row: any) => row.fundingTxid === tx.txid);
    assert.equal(pending.capacitySats, capacity);
    assert.equal(pending.isOpener, peer === id);
    assert.equal(pending.htlcUsable, false);
    assert.equal(pending.maxSendableSats, 0);
    assert.equal((await wallet(peer, 'liquidity')).maxSendableSats, 0);
  }
  console.log('PASS combined funding pending with zero sendable', { txid: tx.txid, capacity, fee });
  return tx.txid;
}

async function confirm(id: string, primary: string, funding: string, reward: string, parent: string) {
  const [block] = rpc('generatetoaddress', 1, reward);
  const txids: string[] = rpc('getblock', block).tx;
  assert.ok(txids.includes(funding));
  assert.ok(txids.includes(parent) && txids.indexOf(parent) < txids.indexOf(funding));
  rpc('generatetoaddress', 5, reward);
  for (const peer of [id, primary]) {
    const rows = await until('a usable channel after normal confirmation depth', () => wallet(peer, 'channels'),
      channels => channels.some((c: any) => c.fundingTxid === funding && c.htlcUsable));
    const live = rows.filter((c: any) => c.htlcUsable);
    assert.equal(live.length, 1);
    assert.equal(live[0].fundingTxid, funding);
    assert.equal(live[0].state, 'NORMAL');
    if (peer === id) assert.ok(live[0].maxSendableSats > 0);
  }
  await until('both deposited coins leave the on-chain wallet', () => wallet(id, 'utxos'),
    coins => coins.length === 0);
}

async function exercise(primaryMode: string, test: string) {
  const label = 'Pending test ' + primaryMode + ' ' + test + ' ' + randomUUID().slice(0, 8);
  const created: string[] = [];
  async function create(name: string, options: object) {
    const base = name === 'primary' && primaryMode === 'uri' && external ? external : manager;
    const { record } = await request('/api/wallets', {
      name: label + ' ' + name, network: 'regtest', ...options,
    }, base);
    managers.set(record.id, base);
    created.push(record.id);
    return ready(record.id);
  }
  try {
    assert.deepEqual(rpc('getrawmempool'), [], 'Start with an empty isolated mempool.');
    const peer = await create('primary', { networkMode: 'clearnet', publicHost: '127.0.0.1', announce: true });
    const link = primaryMode === 'internal' ? { primaryWalletId: peer.id }
      : { primaryUri: peer.nodeId + '@127.0.0.1:' + peer.listenPort };
    const { id, lfbw } = await create('wallet', { lfbw: { enabled: true, ...link, trusted: true, initialChannelSats: 0 } });
    assert.equal(lfbw.mode, primaryMode === 'internal' ? 'internal' : 'external');
    console.log('RUN', label, { id, primary: peer.id });
    const reward = core(miner, 'getnewaddress');
    const coins = await deposits(id, label.replaceAll(' ', '-'), reward);
    const parent = rpc('sendrawtransaction', coins.parent);
    const deposit = output(parent, coins.second, 50_000);
    const funding = await fundingFor(id, peer.id, coins.small, deposit);
    if (test === 'success') {
      await confirm(id, peer.id, funding, reward, parent);
    } else {
      const live = process.env.REGTEST_DEPOSIT_LIVE === '1' && !restartsCore(test);
      const height = rpc('getblockcount');
      if (!live) await host(id, '/stop');
      const signedChild = test === 'resurrect' ? rpc('getrawtransaction', funding) : undefined;
      let replacement;
      if (restartsCore(test)) {
        await evict(parent, funding);
      } else {
        replacement = rpc('sendrawtransaction', test === 'cancel' ? coins.cancel : coins.replace);
        assert.deepEqual(rpc('getrawmempool'), [replacement]);
        if (!live && test === 'cancel') rpc('generatetoaddress', 6, reward);
      }
      if (!live) {
        await host(id, '/start');
        await ready(id);
      }
      if (test !== 'replace') {
        await waitForSmall(id, coins.small);
        await until('no missing funding in the active channel list', () => wallet(id, 'channels'),
          rows => rows.every((c: any) => ['CLOSED', 'FORCE_CLOSED'].includes(c.state)));
        if (live) {
          assert.equal(rpc('getblockcount'), height);
          assert.deepEqual(rpc('getrawmempool'), [replacement]);
          rpc('generatetoaddress', 1, reward);
        }
        assert.deepEqual(rpc('getrawmempool'), []);
      }
      if (test === 'resurrect') {
        // Re-deliver the exact signed pair together, with no window to
        // accidentally fund a new channel between the two broadcasts.
        const result = rpc('submitpackage', [coins.parent, signedChild]);
        assert.equal(result.package_msg, 'success');
        assert.equal(await fundingFor(id, peer.id, coins.small, deposit), funding);
        await confirm(id, peer.id, funding, reward, parent);
      } else if (test !== 'evict') {
        const incoming = test === 'replace' ? replacement : core(miner, 'sendtoaddress', coins.second, 0.0005);
        const retry = await fundingFor(id, peer.id, coins.small, output(incoming, coins.second, 50_000));
        if (live && test === 'replace') assert.equal(rpc('getblockcount'), height);
        assert.notEqual(retry, funding);
        await confirm(id, peer.id, retry, reward, incoming);
      }
    }
    console.log('PASS', label);
  } finally {
    for (const id of created.reverse()) await host(id, '/stop');
  }
}

await verifyChain();
for (const test of scenario ? [scenario] : scenarios) {
  for (const primaryMode of mode ? [mode] : modes) await exercise(primaryMode, test);
}
