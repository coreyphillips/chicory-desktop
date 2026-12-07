'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

// Execute the edited methods with independent connection, refresh and bind gates.
async function fixture() {
  const { nodeEdits, headerEdits, patchStartup } = await import('../scripts/engine-startup.mjs');
  const [sweep, listen, sync, refresh, fallback] = nodeEdits.map(([before]) => before);
  const [first, retry] = headerEdits.map(([before]) => before);
  const { node, backend } = patchStartup(`(class {
    async init() {
${sweep}
      this.sweepDestinationScript = sweepDestinationScript;
${listen}
      await this.bind();
${sync}
      this._initialSync = (async () => {
${refresh}
        await attempt;
      })();
    }
    async resolveWalletSweepScript() {
      const fresh = await this.scan();
${fallback}
      return this.wallet.change;
    }
  })`, `(async function () {
${first}
    if (result.isErr()) {
${retry}
    }
    return result;
  })`);
  const connect = Promise.withResolvers(), refreshGate = Promise.withResolvers(), bind = Promise.withResolvers();
  const calls = [];
  const ok = { isErr: () => false };
  const source = {
    connectedToElectrum: false,
    connectToElectrum: async () => { calls.push('connect'); return connect.promise; },
    subscribeToHeader: async () => { calls.push('headers'); return ok; },
  };
  const Host = vm.runInNewContext(node, {
    live_data_1: { refreshLiveWallet: () => { calls.push('refresh'); return refreshGate.promise; } },
  });
  const host = Object.assign(new Host(), {
    wallet: { change: Buffer.from([1]), electrum: source },
    node: { setSweepDestinationScript: script => calls.push(script[0]) },
    bind: () => { calls.push('bind'); return bind.promise; },
    scheduleSweepAddressRefresh: () => calls.push('retry sweep'),
    log() {},
  });
  const subscribe = vm.runInNewContext(backend).bind({ electrum: source, withTimeout: promise => promise });
  return { host, connect, refreshGate, bind, calls, ok, subscribe, source };
}

test('the configured handshake overlaps binding and one refresh updates the local sweep destination', async () => {
  const { host, connect, refreshGate, bind, calls, ok } = await fixture();
  const creating = host.init();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(host.sweepDestinationScript[0], 1);
  assert.deepEqual(calls, ['connect', 'bind']);
  connect.resolve(ok);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['connect', 'bind', 'refresh']);
  bind.resolve();
  await creating;
  host.wallet.change = Buffer.from([2]);
  refreshGate.resolve(ok);
  await host._initialSync;
  assert.deepEqual(calls, ['connect', 'bind', 'refresh', 2]);
});

test('failed refreshes retry and late results cannot redirect a replacement node', async () => {
  for (const state of ['failed', 'destroyed', 'replaced']) {
    const { host, connect, refreshGate, bind, calls, ok } = await fixture();
    bind.resolve();
    connect.resolve(ok);
    await host.init();
    host.wallet.change = Buffer.from([2]);
    if (state === 'destroyed') host.destroyed = true;
    if (state === 'replaced') host.node = {};
    refreshGate.resolve(state === 'failed' ? { isErr: () => true, error: new Error('offline') } : ok);
    await host._initialSync;
    assert.equal(host.sweepDestinationScript[0], 1);
    assert.deepEqual(calls.slice(3), state === 'failed' ? ['retry sweep'] : []);
  }
});

test('both header attempts honor the configured connection and never revive a stopped wallet', async () => {
  const { subscribe, source, connect, calls, ok } = await fixture();
  const pending = subscribe();
  assert.deepEqual(calls, ['connect']);
  connect.resolve({ isErr: () => true });
  assert.ok((await pending).isErr());
  assert.deepEqual(calls, ['connect', 'connect']);
  calls.length = 0;
  source.isDisconnected = true;
  await subscribe();
  assert.deepEqual(calls, ['headers']);
  source.isDisconnected = false;
  source.connectToElectrum = async () => { calls.push('connect'); return ok; };
  await subscribe();
  assert.deepEqual(calls, ['headers', 'connect', 'headers']);
});
