// Use a distinct daemon operation so an older engine cannot silently ignore
// the requirement to track a funding transaction with an unconfirmed parent.
import fs from 'node:fs';

const construct = '        this._nodeConstructMs = Date.now() - constructStarted;';
const shutdown = '    async destroy() {';
const graceful = '    async gracefulShutdown(timeoutMs = 30000) {';
const closing = `    getPendingCloseBalanceSats(channels = this.node.listChannels()) {
        const recovering = new Set([
            types_7.ChannelState.FORCE_CLOSED,
            types_7.ChannelState.SHUTTING_DOWN,
            types_7.ChannelState.NEGOTIATING_CLOSING
        ]);
        let totalMsat = 0n;
        for (const ch of channels) {`;
const errored = `    getErroredBalanceSats(channels = this.node.listChannels()) {
        let totalMsat = 0n;
        for (const ch of channels) {`;
const swap = '        this.node.destroy();';
const channels = '        return this.node.listChannels().map((ch) => this.toChannelInfo(ch));';
const signature = '    _openChannel(pubkey, amountSats, { pushSats, satsPerVbyte, max = false, trusted = false }) {';
const open = '        const channel = fundingOrRefuse(() => this.node.openChannel(pubkey, fundingSatoshis, pushMsat, satsPerVbyte, max, trusted));';
const route = "        'POST /channel/open': (body) => {";
const scope = "    { method: 'POST', path: '/channel/open', scopes: [], idempotent: true },";

export const earlyNodeEdits = [
  [construct, construct + "\n        this.earlyFunding = require('./early-funding.cjs').installEarlyFundingRecovery(this);"],
  [shutdown, shutdown + '\n        this.earlyFunding?.close();'],
  [graceful, graceful + '\n        this.earlyFunding?.close();'],
  [closing, closing + '\n            if (this.earlyFunding?.isDormant(ch.channelId)) continue;'],
  [errored, errored + '\n            if (this.earlyFunding?.isDormant(ch.channelId)) continue;'],
  [swap, '        this.earlyFunding?.close();\n' + swap],
  [channels, `        return this.node.listChannels()
            .filter((ch) => !this.earlyFunding?.isDormant(ch.channelId))
            .map((ch) => this.toChannelInfo(ch));`],
  [signature, signature.replace('trusted = false', 'trusted = false, earlyFunding = false')],
  [open, `        const start = () => this.node.openChannel(pubkey, fundingSatoshis, pushMsat, satsPerVbyte, max, trusted);
        const channel = fundingOrRefuse(() => earlyFunding ? this.earlyFunding.open(pubkey, start) : start());`],
];

export const earlyDaemonEdits = [[route, `        'POST /channel/open-early': async (body) => {
            const { pubkey, host, port, amountSats, satsPerVbyte, inputs } = body;
            if (!pubkey || body.max !== true || body.trusted !== false ||
                !Array.isArray(inputs) || !inputs.length || (host !== undefined) !== (port !== undefined))
                return failure('INVALID_PARAMS', 'Expected a confirmation-gated wallet sweep.');
            if (host !== undefined) await node.connectPeer(pubkey, host, port);
            if (await node.earlyFunding.check())
                return failure('CHANNEL_PENDING', 'A deposit is already funding a channel.');
            // Recheck after connecting. The quote and the decision must still
            // refer to the same unfrozen wallet inputs and the same first open.
            const coins = node.listUtxos().filter(u => !u.frozen);
            const keys = coins.map(u => u.txid + ':' + u.vout).sort();
            if (keys.length !== inputs.length || keys.some((key, i) => key !== inputs[i]) ||
                !coins.some(u => Number.isSafeInteger(u.height) && u.height <= 0) ||
                node.listChannels().some(c => c.peerPubkey === pubkey && !['CLOSED', 'FORCE_CLOSED'].includes(c.state)))
                return failure('STALE_FUNDING', 'The channel or deposits changed. Refresh the funding quote.');
            return success(node.openChannel(pubkey, amountSats, { satsPerVbyte, max: true, trusted: false, earlyFunding: true }));
        },
` + route], [
  "        'channel:opening',\n        'channel:ready',",
  "        'channel:opening',\n        'channel:ready',\n        'channel:funding-released',"
]];
export const earlyRouteEdits = [[scope, scope + '\n' + scope.replace('/channel/open', '/channel/open-early')]];

export function patchEarlyOpen(node, daemon, routes, helperPath) {
  const files = [[node, earlyNodeEdits], [daemon, earlyDaemonEdits], [routes, earlyRouteEdits]];
  const exactlyOnce = (s, part) => s.split(part).length === 2;
  const complete = files.every(([text, edits]) => edits.every(([, after]) => exactlyOnce(text, after)));
  if (!complete && files.some(([text, edits]) => edits.some(([before, after]) =>
    !exactlyOnce(text, before) || text.includes(after)))) {
    throw new Error('Unexpected early channel funding patch. No files were changed.');
  }
  const helper = fs.readFileSync(new URL('./early-funding.cjs', import.meta.url), 'utf8');
  const installed = fs.existsSync(helperPath) ? fs.readFileSync(helperPath, 'utf8') : null;
  const apply = ([text, edits]) => complete ? text :
    edits.reduce((code, [before, after]) => code.replace(before, () => after), text);
  const [patchedNode, patchedDaemon, patchedRoutes] = files.map(apply);
  return { node: patchedNode, daemon: patchedDaemon, routes: patchedRoutes, helper: installed === helper ? null : helper };
}
