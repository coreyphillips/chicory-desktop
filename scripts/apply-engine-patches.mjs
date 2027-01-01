import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { patchFundingInputs } from './engine-funding-inputs.mjs';
import { patchEarlyOpen } from './engine-early-open.mjs';
import { patchStartup } from './engine-startup.mjs';

export const ORIGINAL_METHOD = `    async getNewAddress() {
        const result = await this.wallet.fetchNextAvailableAddress();
        if (result.isErr()) {
            throw new errors_1.BeignetError('ADDRESS_FAILED', result.error.message);
        }
        return result.value.addressIndex.address;
    }`;
export const FRESH_METHOD = `
    // chicory-host-fresh-address-v2: persist the advance before watching it.
    async getFreshReceiveAddress() {
        // While a payment arrives, the new address can be the one the wallet has just named. At its limit it always is.
        let address;
        for (let tries = 0; address === undefined; tries++) {
            if (tries === 3) throw new errors_1.BeignetError('RECEIVE_ADDRESS_LIMIT', 'The unused receive address limit has been reached.');
            const current = await this.wallet.fetchNextAvailableAddress();
            if (current.isErr()) throw new errors_1.BeignetError('ADDRESS_FAILED', current.error.message);
            const generated = await this.wallet.generateNewReceiveAddress();
            if (generated.isErr()) throw new errors_1.BeignetError('ADDRESS_FAILED', generated.error.message);
            if (generated.value.address !== current.value.addressIndex.address) address = generated.value.address;
        }
        const bitcoin = require('bitcoinjs-lib');
        const script = bitcoin.address.toOutputScript(address, this.getBitcoinNetwork());
        const scriptHash = require('crypto').createHash('sha256').update(script).digest().reverse().toString('hex');
        const watched = await this.wallet.electrum.subscribeToAddresses({ scriptHashes: [scriptHash] });
        if (watched.isErr())
            throw new errors_1.BeignetError('ADDRESS_FAILED', 'The address was reserved but its payment notifications could not be connected.');
        return address;
    }`;
const ORIGINAL_ROUTE = 'const address = await node.getNewAddress();';
const FRESH_ROUTE = 'const address = body?.fresh === true ? await node.getFreshReceiveAddress() : await node.getNewAddress(); // chicory-host-fresh-address-v1';
const RESPONSES = [
  ['return success({ address });', 'return success({ address, ...(body?.fresh === true ? { fresh: true } : {}) });'],
  ['return success({ address, bip21: uri.value });', 'return success({ address, bip21: uri.value, ...(body?.fresh === true ? { fresh: true } : {}) });'],
];
const once = (text, needle) => text.split(needle).length === 2;

// The daemon builds every node as a zero-reserve primary, which never accepts
// its primary's reserve waiver. A desktop wallet is a client like Chicory
// mobile, whose engine builds its node as a wallet: without the waiver the
// home channel keeps a reserve (546 sats at least) that Lightning can never
// send, so send max stopped short of zero. A daemon that is a primary, one
// that waives its clients' reserve or sells JIT receives, keeps its role.
export const ORIGINAL_ZERO_RESERVE = `            zeroReserve: {
                role: 'primary',
                advertise: opts.waiveClientReserve === true,
                waiveClientReserve: opts.waiveClientReserve === true
            },`;
export const WALLET_ZERO_RESERVE = `            // chicory-host-zero-reserve-v1: a wallet accepts its primary's reserve waiver.
            zeroReserve: opts.waiveClientReserve === true || opts.jitReceive?.enabled === true || opts.assetConversion === true
                ? {
                    role: 'primary',
                    advertise: opts.waiveClientReserve === true,
                    waiveClientReserve: opts.waiveClientReserve === true
                }
                : { role: 'wallet', advertise: true, waiveClientReserve: false },`;

/** Patch an installed package or an isolated copy, never a source checkout. */
export function patchEngine(directory) {
  const root = path.resolve(directory);
  if (fs.existsSync(path.join(root, '.git'))) throw new Error('Refusing to patch a source checkout. Install or copy the engine first.');
  const packageInfo = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (packageInfo.name !== 'beignet' || packageInfo.version !== '0.47.15') throw new Error('The host patch requires exactly Beignet 0.47.15.');
  const nodePath = path.join(root, 'dist/cli/beignet-node.js');
  const daemonPath = path.join(root, 'dist/cli/daemon.js');
  const node = fs.readFileSync(nodePath, 'utf8');
  const daemon = fs.readFileSync(daemonPath, 'utf8');
  // Each patch is either already applied exactly once or applies to its
  // reviewed original exactly once. Both are checked before anything is written.
  const freshDone = once(node, FRESH_METHOD) && once(daemon, FRESH_ROUTE) && RESPONSES.every(([, replacement]) => once(daemon, replacement));
  if (!freshDone && (node.includes('chicory-host-fresh-address-') || daemon.includes('chicory-host-fresh-address-v1') || !once(node, ORIGINAL_METHOD) || !once(daemon, ORIGINAL_ROUTE) || !RESPONSES.every(([original]) => once(daemon, original))))
    throw new Error('The engine source shape does not match the reviewed fresh-address patch. No files were changed.');
  const reserveDone = once(node, WALLET_ZERO_RESERVE) && !node.includes(ORIGINAL_ZERO_RESERVE);
  if (!reserveDone && (node.includes('chicory-host-zero-reserve-v1') || !once(node, ORIGINAL_ZERO_RESERVE)))
    throw new Error('The engine source shape does not match the reviewed zero-reserve patch. No files were changed.');
  const backendPath = path.join(root, 'dist/lightning/chain/electrum-backend.js');
  const backend = fs.readFileSync(backendPath, 'utf8');
  const startup = patchStartup(node, backend);
  const routesPath = path.join(root, 'dist/cli/routes.js');
  const routes = fs.readFileSync(routesPath, 'utf8');
  let nodePatched = startup.node;
  if (!freshDone) nodePatched = nodePatched.replace(ORIGINAL_METHOD, ORIGINAL_METHOD + FRESH_METHOD);
  if (!reserveDone) nodePatched = nodePatched.replace(ORIGINAL_ZERO_RESERVE, WALLET_ZERO_RESERVE);
  let daemonPatched = daemon;
  if (!freshDone) {
    daemonPatched = daemonPatched.replace(ORIGINAL_ROUTE, FRESH_ROUTE);
    for (const [original, replacement] of RESPONSES) daemonPatched = daemonPatched.replace(original, replacement);
  }
  const helperPath = path.join(root, 'dist/cli/early-funding.cjs');
  const early = patchEarlyOpen(nodePatched, daemonPatched, routes, helperPath);
  const fundingWrites = patchFundingInputs(root);
  if (!fundingWrites.length && early.node === node && early.daemon === daemon && early.routes === routes && !early.helper && startup.backend === backend)
    return { changed: false, version: packageInfo.version };
  for (const [file, text] of fundingWrites) fs.writeFileSync(file, text);
  if (early.helper) fs.writeFileSync(helperPath, early.helper);
  if (early.routes !== routes) fs.writeFileSync(routesPath, early.routes);
  if (early.node !== node) fs.writeFileSync(nodePath, early.node);
  if (startup.backend !== backend) fs.writeFileSync(backendPath, startup.backend);
  if (early.daemon !== daemon) fs.writeFileSync(daemonPath, early.daemon);
  return { changed: true, version: packageInfo.version };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = process.argv[2];
  if (!directory) throw new Error('Usage: node scripts/apply-engine-patches.mjs /path/to/installed/beignet');
  const result = patchEngine(directory);
  console.log(`Beignet ${result.version} host patches ${result.changed ? 'applied' : 'already present'}.`);
}
