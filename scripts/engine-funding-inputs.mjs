// Peer acceptance and wallet selection can happen well after the original quote.
// Bind the actual v1 transaction and v2 contribution to the same outpoints
// before any coin is frozen or the transaction is sent to the peer.
import fs from 'node:fs';
import path from 'node:path';

const v1 = 'this.fundingProvider.buildFundingTransaction(address, state.fundingSatoshis, satsPerByte, fundMax)';
const v2 = 'fp.selectMaxDualFundingInputs()';
const pledge = `        // Pledge the built tx's inputs: the tx is broadcast later (after the
        // channel handshake), and until the wallet sees that spend these coins
        // must be off limits to every other funding.
        for (const input of tx.ins) {
            const txid = Buffer.from(input.hash).reverse().toString('hex');
            await this.pledgeOrThrow(txid, input.index);
        }`;
const afterAmount = '        // getHash() returns txid in internal byte order (per BOLT 2)';
const beforeV2 = '        // Pledge every selected coin: it now belongs to a funding negotiation';
const methods = `    checkOpeningInputs(actual, expected) {
        if (expected === undefined) return;
        const available = this.wallet.listUtxos()
            .filter(u => !this.wallet.isUtxoFrozen?.(u.tx_hash, u.tx_pos))
            .map(u => u.tx_hash + ':' + u.tx_pos).sort();
        const same = keys => keys.length === expected.length && keys.every((k, i) => k === expected[i]);
        if (!expected.length || new Set(actual).size !== expected.length || !same(actual.sort()) ||
            !same(available) || actual.some(key => this.pledged.has(key)))
            throw new Error('Funding inputs changed during channel opening');
    }
    async pledgeOpeningInputs(coins, expected) {
        const acquired = [];
        try {
            for (const coin of coins) {
                const key = coin.txid + ':' + coin.vout;
                const held = this.pledged.has(key);
                await this.pledgeOrThrow(coin.txid, coin.vout);
                if (!held) acquired.push(coin);
                if (expected !== undefined && !this.ownedFreezes.has(key))
                    throw new Error('Funding input was frozen during selection');
            }
        } catch (error) {
            await this.releaseInputPledgesLocked(acquired);
            throw error;
        }
    }`;
const build = '    async buildFundingTransaction(address, amountSats, satsPerByte, max = false) {';
const locked = '    async buildFundingTransactionLocked(address, amountSats, satsPerByte, max = false) {';
const select = "return this.gatherWalletInputs('max-funded v2 open', () => total);";
const olderRelease = `        return this.runSelection(async () => {
            this.adoptStalePledges();
            for (const { txid, vout } of outpoints) {`;
const olderEnd = `                this.pledged.set(key, 0);
                this.renewedPledges.delete(key);
            }
        });`;
const olderPledge = `        for (const utxo of selected) {
            await this.pledgeOrThrow(utxo.tx_hash, utxo.tx_pos);
        }`;

export const fundingEdits = [
  ['node/lightning-node.js', [
    [v1, v1.slice(0, -1) + ', fundMax ? this.fundingProvider.openingInputs?.(tempId, state.zeroConfEnabled) : undefined)'],
  ]],
  ['channel/channel-manager.js', [
    [v2, 'fp.selectMaxDualFundingInputs(fp.openingInputs?.(tempId, state.zeroConfEnabled))'],
  ]],
  ['wallet/wallet-funding-provider.js', [
    [build, methods + '\n' + build.replace('max = false', 'max = false, expectedInputs')],
    ['this.buildFundingTransactionLocked(address, amountSats, satsPerByte, max)',
      'this.buildFundingTransactionLocked(address, amountSats, satsPerByte, max, expectedInputs)'],
    [locked, locked.replace('max = false', 'max = false, expectedInputs')],
    [pledge, '        // Reserve inputs only after validating the funding output and amount.'],
    [afterAmount, `        const coins = tx.ins.map(i => ({ txid: Buffer.from(i.hash).reverse().toString('hex'), vout: i.index }));
        this.checkOpeningInputs(coins.map(c => c.txid + ':' + c.vout), expectedInputs);
        await this.pledgeOpeningInputs(coins, expectedInputs);
` + afterAmount],
    ['async selectMaxDualFundingInputs() {', 'async selectMaxDualFundingInputs(expectedInputs) {'],
    [select, "return this.gatherWalletInputs('max-funded v2 open', () => total, false, { expectedInputs });"],
    [beforeV2, `        if (opts?.expectedInputs !== undefined) {
            const actual = inputs.map(i => bitcoin.Transaction.fromBuffer(i.prevTx).getId() + ':' + i.prevOutputIndex);
            this.checkOpeningInputs(actual, opts.expectedInputs);
            const coins = selected.map(u => ({ txid: u.tx_hash, vout: u.tx_pos }));
            this.checkOpeningInputs(coins.map(c => c.txid + ':' + c.vout), opts.expectedInputs);
            await this.pledgeOpeningInputs(coins, opts.expectedInputs);
            return { inputs, changeScript };
        }
` + beforeV2],
    [olderRelease, `        return this.runSelection(async () => {
            this.adoptStalePledges();
            return this.releaseInputPledgesLocked(outpoints);
        });
    }
    async releaseInputPledgesLocked(outpoints) {
            for (const { txid, vout } of outpoints) {`],
    [olderEnd, olderEnd.slice(0, olderEnd.lastIndexOf('\n')) + '\n        // Release completes under the selection lock.'],
    [olderPledge, '        await this.pledgeOpeningInputs(selected.map(u => ({ txid: u.tx_hash, vout: u.tx_pos })));'],
  ]],
];

export function patchFundingInputs(root) {
  const writes = [];
  for (const [name, edits] of fundingEdits) {
    const file = path.join(root, 'dist/lightning', name);
    const source = fs.readFileSync(file, 'utf8');
    let text = source;
    const once = s => source.split(s).length === 2;
    if (edits.every(([, after]) => once(after))) continue;
    for (const [before, after] of edits) {
      if (!once(before) || source.includes(after))
        throw new Error('Unexpected funding input patch in ' + name + '. No files were changed.');
      text = text.replace(before, () => after);
    }
    writes.push([file, text]);
  }
  return writes;
}
