// Adapted from the portable engine's startup and Electrum fixes. Both
// halves must ship together: without the blocking scan the chain watcher
// can start before the wallet has established its configured connection.
const sweep = `        // This can fail if Electrum isn't connected yet at startup; if so we keep
        // retrying in the background (see scheduleSweepAddressRefresh) and redirect
        // sweeps to the wallet once an address resolves, instead of being stuck on
        // the funding-key fallback for the whole session.
        // Bounded: the fresh-address leg can enter the untimed Electrum
        // handshake, and unbounded it hangs create() itself (issue #548
        // review). scheduleSweepAddressRefresh below keeps retrying.
        const sweepDestinationScript = await this.raceWithTimeout(this.resolveWalletSweepScript().catch(() => undefined), BeignetNode.STARTUP_ADDRESS_LOOKUP_TIMEOUT_MS);`;
const local = `        // The initial sync scans both chains and updates this local destination.
        const sweepDestinationScript = await this.resolveLocalWalletSweepScript();`;
const fallback = `        if (fresh)
            return fresh;
        // Fallback: the wallet's stored change address, read locally with NO`;
const split = `        if (fresh)
            return fresh;
        return this.resolveLocalWalletSweepScript();
    }
    async resolveLocalWalletSweepScript() {
        // Fallback: the wallet's stored change address, read locally with NO`;

// Turn the existing bounded background sync into a method, keeping its
// deadline, waitForInitialSync promise and subscription behavior intact.
const listen = '        // 10. Start listening if port specified. Non-fatal: a refused bind is';
const sync = '        // 15. Initial wallet sync, in the background so create() keeps its';
const start = `    }
    startInitialWalletSync() {
        const { wallet, node } = this;
        const current = () => !this.destroyed && wallet === this.wallet && node === this.node;
        // Initial wallet sync, in the background so create() keeps its`;
const refresh = `            const attempt = (0, live_data_1.refreshLiveWallet)(this.wallet)
                .then((res) => {
                if (res.isErr()) {
                    this.log('warn', 'Initial wallet refresh failed', {
                        error: res.error.message
                    });
                }
            })
                .catch((err) => {
                this.log('warn', 'Initial wallet refresh failed', {
                    error: err instanceof Error ? err.message : String(err)
                });
            });`;
const update = `            const attempt = (async () => {
                // Join the chain watcher's handshake before refresh chooses a fee source.
                // On a failed connection, let the wallet run its normal retry and fallback.
                const source = wallet.electrum;
                if (source.connectedToElectrum === false && !source.isDisconnected)
                    await source.connectToElectrum({});
                if (!current() || source.isDisconnected) return;
                const res = await (0, live_data_1.refreshLiveWallet)(wallet);
                if (!current()) return;
                if (res.isErr()) throw res.error;
                const fresh = await this.resolveLocalWalletSweepScript();
                if (current() && fresh && !this.sweepDestinationScript?.equals(fresh)) {
                    this.sweepDestinationScript = fresh;
                    node.setSweepDestinationScript(fresh);
                }
            })().catch((err) => {
                if (!current()) return;
                this.log('warn', 'Initial wallet refresh failed', {
                    error: err instanceof Error ? err.message : String(err)
                });
                this.scheduleSweepAddressRefresh();
            });`;

const first = "        let result = await this.withTimeout(this.electrum.subscribeToHeader(), 'subscribeToHeaders');";
const guarded = `        const subscribe = async () => {
            const source = this.electrum;
            if (source.connectedToElectrum === false && !source.isDisconnected) {
                const connection = await source.connectToElectrum({});
                if (connection.isErr()) return connection;
            }
            return source.subscribeToHeader();
        };
        let result = await this.withTimeout(subscribe(), 'subscribeToHeaders');`;
const retry = "            result = await this.withTimeout(this.electrum.subscribeToHeader(), 'subscribeToHeaders(retry)');";

export const nodeEdits = [
  [sweep, local],
  [listen, '        this.startInitialWalletSync();\n' + listen],
  [sync, start],
  [refresh, update],
  [fallback, split],
];
export const headerEdits = [
  [first, guarded],
  [retry, retry.replace('this.electrum.subscribeToHeader()', 'subscribe()')],
];

export function patchStartup(node, backend) {
  const files = [[node, nodeEdits], [backend, headerEdits]];
  const once = (text, part) => text.split(part).length === 2;
  const matches = index => files.every(([text, edits]) => edits.every(pair => once(text, pair[index])));
  if (matches(1)) return { node, backend };
  if (!matches(0) || files.some(([text, edits]) => edits.some(([, after]) => text.includes(after)))) {
    throw new Error('The engine does not match the reviewed startup patch. No files were changed.');
  }
  const apply = (text, edits) => edits.reduce((code, [before, after]) => code.replace(before, after), text);
  return { node: apply(node, nodeEdits), backend: apply(backend, headerEdits) };
}
