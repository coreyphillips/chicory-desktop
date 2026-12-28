import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { FundingHold, WalletRecord, WalletSnapshot } from '@beignet/wallet-core';

/*
 * A deposit is in the channel before it confirms. If its coins are spent
 * elsewhere the whole channel is on hold, and what was in it before the deposit
 * can be neither spent nor received over. These are the tables that say how the
 * app shows it: what Home draws and says, what Send says, and what Settings
 * offers. With an engine that reports none of it, each answers as before.
 */

// The app's models are plain modules once an import without an ending finds its
// file, and what is drawn is left out.
const LEFT_OUT: Record<string, string> = {
  'react-native': 'export const Platform = { OS: "web", select: value => value.web ?? value.default };',
  'react-native-reanimated': 'export const Easing = { bezier() {}, inOut() {} }; export const withSequence = 0, withSpring = 0, withTiming = 0;',
  '../../glyphs/Bloom': 'export const PETALS = 0, PETAL_LENGTHS = [], petalAngle = () => 0;',
  '../../glyphs/QrBloom': 'export const QR_CARD_GONE = 0;',
};
registerHooks({
  resolve(specifier, context, next) {
    if (specifier in LEFT_OUT)
      return { url: 'data:text/javascript,' + encodeURIComponent(LEFT_OUT[specifier]), shortCircuit: true };
    if (specifier.startsWith('.') && context.parentURL?.includes('/web/chicory/src/') && !/\.tsx?$/.test(specifier)) {
      const file = ['.ts', '/index.ts'].map(ending => new URL(specifier + ending, context.parentURL)).find(url => existsSync(url));
      if (file) return next(file.href, context);
    }
    return next(specifier, context);
  },
});
const { copy } = await import('../chicory/src/design/copy/index.ts');
const {
  backdropVisual, holdVisual, onHoldSats, unreachableSats, vesselVisual,
} = await import('../chicory/src/scenes/home/visual.ts');
const { refusalLook } = await import('../chicory/src/scenes/receive/model.ts');
const { amountTone, amountWords, failureTone, sendFailure } = await import('../chicory/src/scenes/send/model.ts');
const { closeRefusal, closeTerms, heldPanel, holdValue } = await import('../chicory/src/scenes/settings/heldChannelModel.ts');
const { HOLD_TILE, HOME, STATUS_ROW, TIGHT_HOME, heroBox, stops, tightHome } = await import('../chicory/src/stage/layout.ts');

type Balance = WalletSnapshot['balance'];
type Lfbw = NonNullable<WalletRecord['lfbw']>;

const DEPOSIT = 'd1'.repeat(32);
const RIVAL = 'e2'.repeat(32);
const CHANNEL = '33'.repeat(32);
const channel = (over: Partial<FundingHold['channels'][number]> = {}): FundingHold['channels'][number] => ({
  channelId: CHANNEL, state: 'held', exit: 'close', txid: DEPOSIT, conflictTxid: RIVAL, ...over,
});
const HELD: FundingHold = {
  state: 'held', sats: 90_000, cancelled: { kind: 'deposit', sats: 60_000 }, exit: 'close', channels: [channel()],
};
const STUCK: FundingHold = {
  ...HELD, exit: 'none', channels: [channel({ exit: 'none', blockedBy: 'used-since' })],
};
const CHECKING: FundingHold = {
  state: 'checking', sats: 90_000, cancelled: { kind: 'deposit', sats: 60_000 },
  channels: [{ channelId: CHANNEL, state: 'checking', txid: DEPOSIT, conflictTxid: RIVAL, confirmations: 2 }],
};
/** Two channels on hold: one can be closed, and most of the money is in the other. */
const MIXED: FundingHold = {
  ...HELD, sats: 550_000, cancelled: { kind: 'payment', sats: 100_000 },
  channels: [channel(), channel({ channelId: '44'.repeat(32), exit: 'none', blockedBy: 'used-since' })],
};
/** No other channel takes money in meanwhile. */
const alone = (hold: FundingHold): FundingHold => ({ ...hold, staysOnChain: true });
/** The engine has not said yet how much is held. */
const { sats: _untold, ...UNTOLD } = HELD;
const balance = (over: Partial<Balance> = {}): Balance => ({
  totalSats: 100_000, availableSats: 100_000, pendingSats: 0, receivableSats: 0, ...over,
});
const held = (over: Partial<Balance> = {}) => balance({ availableSats: 10_000, heldSats: 90_000, ...over });
const checking = (over: Partial<Balance> = {}) => balance({ availableSats: 10_000, ...over });
const decided = (action: 'wait', reason: string): Lfbw => ({ enabled: true, lastChannelize: { action, reason, at: 1 } });

/** The vessel as it always was: all bloom, or bloom beside plain glass. */
const PLAIN = {
  weight: 'hairline', solid: 1, unreachable: 0, reach: null, onHold: 0,
  fill: 'glass', sheen: 'none', glyph: null, tone: 'bloom', retry: false,
} as const;

test('without a hold the vessel and its words are what they were', () => {
  assert.deepEqual(vesselVisual(balance(), undefined), PLAIN);
  assert.deepEqual(
    vesselVisual(balance({ totalSats: undefined as never, availableSats: 75_000, pendingSats: 25_000 }), undefined),
    { ...PLAIN, weight: 'swollen', solid: 0.75, sheen: 'sweep' },
  );
  // A channel whose peer is away, and one that keeps some back.
  assert.deepEqual(vesselVisual(balance({ availableSats: 40_000 }), undefined, false),
    { ...PLAIN, weight: 'swollen', solid: 0.4, unreachable: 0.6, reach: 'unplugged' });
  assert.deepEqual(vesselVisual(balance({ availableSats: 40_000 }), undefined, true),
    { ...PLAIN, weight: 'swollen', solid: 0.4, unreachable: 0.6, reach: 'held' });
  // The payer's funding both nodes put back is still its own case.
  assert.equal(vesselVisual(balance(), {
    enabled: true, lastSplice: { state: 'conflicted', spliceTxid: null, conflictTxid: null, at: 1 },
  }).glyph, 'rewind');
  assert.equal(copy.home.split(100_000, 0), '100,000 sats ready to send');
  assert.equal(copy.home.split(40_000, 5_000, 55_000),
    '40,000 sats ready to send, 5,000 sats arriving, 55,000 sats out of reach');
  assert.equal(holdVisual({ balance: balance() }), null);
  assert.equal(onHoldSats({ balance: balance() }), 0);
});

test('held money is a part of its own in the vessel: not spendable, not arriving, not out of reach', () => {
  for (const connected of [true, false]) {
    const visual = vesselVisual(held(), undefined, connected);
    assert.deepEqual(visual, { ...PLAIN, weight: 'swollen', solid: 0.1, onHold: 0.9 }, 'connected ' + connected);
  }
  assert.equal(unreachableSats(held()), 0);
  // All of it held: nothing is drawn as spendable.
  assert.deepEqual(vesselVisual(held({ totalSats: 90_000, availableSats: 0 }), undefined),
    { ...PLAIN, weight: 'swollen', solid: 0, onHold: 1 });
  // A deposit that came later is on its way beside it, and each part keeps its share.
  const three = vesselVisual(held({ totalSats: 200_000, availableSats: 60_000, pendingSats: 50_000 }), undefined);
  assert.deepEqual([three.solid, three.onHold, three.unreachable, three.sheen], [0.3, 0.45, 0, 'sweep']);
});

test('money away in another channel stays out of reach beside the held part, and a reserve is not read into it', () => {
  // 30,000 sats more, in a channel whose peer is away.
  const visual = vesselVisual(held({ totalSats: 130_000 }), undefined, false);
  assert.equal(unreachableSats(held({ totalSats: 130_000 })), 30_000);
  assert.deepEqual([visual.reach, visual.onHold], ['unplugged', 90_000 / 130_000]);
  // The held channel keeps no reserve of its own outside the figure, so the 2%
  // allowance is of the rest: 3,000 sats left over are not explained by it.
  assert.equal(unreachableSats({ totalSats: 503_000, availableSats: 0, pendingSats: 0, heldSats: 500_000 }), 3_000);
  // What a reserve does explain is still never called out of reach.
  assert.equal(unreachableSats(held({ totalSats: 101_000 })), 0);
});

test('while a transfer is checked its channel is drawn as held, from money that is still in the total', () => {
  const snapshot = { balance: checking(), fundingHold: CHECKING };
  assert.equal(onHoldSats(snapshot), 90_000);
  const visual = vesselVisual({ ...checking(), heldSats: onHoldSats(snapshot) }, undefined);
  assert.deepEqual([visual.solid, visual.onHold, visual.unreachable, visual.reach], [0.1, 0.9, 0, null]);
  // Never more than the total holds past what can be sent and what is arriving.
  assert.equal(onHoldSats({ balance: checking({ availableSats: 40_000, pendingSats: 5_000 }), fundingHold: CHECKING }), 55_000);
});

test('the figure of a held channel comes from the balance, also before the reason has been read', () => {
  assert.equal(onHoldSats({ balance: held(), fundingHold: HELD }), 90_000);
  assert.equal(onHoldSats({ balance: held() }), 90_000);
  assert.equal(holdVisual({ balance: held() }), null, 'the tile waits for the reason');
});

test('the vessel names each part, and money that stays on chain is not said to arrive', () => {
  assert.equal(copy.home.split(10_000, 5_000, 0, 90_000),
    '10,000 sats ready to send, 5,000 sats arriving, 90,000 sats on hold');
  assert.equal(copy.home.split(10_000, 0, 3_000, 90_000, true),
    '10,000 sats ready to send, 90,000 sats being checked, 3,000 sats out of reach');
  assert.equal(copy.home.split(0, 5_000, 0, 90_000, false, true),
    '0 sats ready to send, 5,000 sats on chain, 90,000 sats on hold');
  // The clock says the same wait, so only its words change.
  const waiting = vesselVisual(held({ totalSats: 130_000, pendingSats: 30_000 }), decided('wait', 'channel-pending'));
  assert.deepEqual([waiting.glyph, waiting.sheen], ['clock', 'slow']);
});

test('money on chain is said to stay there while no other channel takes it in', () => {
  const waits = (fundingHold: FundingHold, sats: Balance) => holdVisual({ balance: sats, fundingHold })?.waits;
  const onChain = held({ totalSats: 130_000, availableSats: 0, pendingSats: 40_000 });
  assert.equal(waits(alone(HELD), onChain), 'It stays on chain while the channel is on hold.');
  assert.equal(waits(alone(CHECKING), checking({ totalSats: 130_000, availableSats: 0, pendingSats: 40_000 })),
    'It stays on chain while the channel is being checked.');
  // Also when none of the held money is the wallet's.
  assert.equal(waits(alone({ ...HELD, sats: 0 }), balance({ totalSats: 40_000, availableSats: 0, pendingSats: 40_000 })),
    'It stays on chain while the channel is on hold.');
  // A second channel takes it in, and nothing waits where nothing is on chain.
  assert.equal(waits(HELD, onChain), null);
  assert.equal(waits(alone(HELD), held({ availableSats: 0 })), null);
});

test('the tile has a glyph of its own for each hold, whispers why, and is heard with its figure', () => {
  const tile = (fundingHold: FundingHold, sats = held()) => holdVisual({ balance: sats, fundingHold });
  assert.deepEqual(tile(HELD), {
    state: 'held', glyph: 'onHold', sats: 90_000,
    words: 'A deposit was cancelled. Close the channel to get this back.',
    label: '90,000 sats. A deposit was cancelled. Close the channel to get this back.',
    hidden: 'Amount hidden. A deposit was cancelled. Close the channel to get this back.',
    why: 'A deposit was cancelled before it confirmed, because its coins were spent elsewhere. The channel that had taken it in is on hold. Force close it in Settings, Channel recovery to get the money back, less the network fees.',
    waits: null,
  });
  const stuck = tile(STUCK);
  assert.equal(stuck?.words, 'A deposit was cancelled. This has to wait for now.');
  assert.match(stuck?.why ?? '', /cannot close it safely right now\. Settings, Channel recovery says why\.$/);
  assert.deepEqual(tile(CHECKING, checking()), {
    state: 'checking', glyph: 'checking', sats: 90_000,
    words: 'Being checked. A deposit will probably not confirm.',
    label: '90,000 sats. Being checked. A deposit will probably not confirm.',
    hidden: 'Amount hidden. Being checked. A deposit will probably not confirm.',
    why: 'A channel takes no payments while a deposit is being checked. It will probably not confirm, because its coins were spent elsewhere. This is settled in about an hour.',
    waits: null,
  });
  // What was cancelled is named as far as it is known.
  for (const kind of ['payment', 'transfer'] as const)
    assert.match(tile({ ...HELD, cancelled: { kind } })?.words ?? '', new RegExp('^A ' + kind + ' was cancelled'));
  // Only the way out promises the money, and nothing says it is lost.
  assert.doesNotMatch(JSON.stringify([stuck, tile(CHECKING, checking())]), /get (?:this|the money) back|lost/);
  // None of the person's money in it: there is no figure to draw or to say.
  const empty = tile({ ...HELD, sats: 0 }, balance());
  assert.deepEqual([empty?.sats, empty?.label, empty?.hidden], [0, empty?.words, empty?.words]);
});

test('with several channels on hold only what a close returns is promised', () => {
  const both = { ...MIXED, channels: [channel(), channel({ channelId: '44'.repeat(32) })] };
  const tile = (fundingHold: FundingHold) =>
    holdVisual({ balance: held({ totalSats: 560_000, heldSats: 550_000 }), fundingHold })!;
  assert.equal(tile(MIXED).words, 'A payment was cancelled. Closing a channel gets back only a part of this.');
  assert.equal(tile(MIXED).why, 'A payment was cancelled before it confirmed, because its coins were spent elsewhere. The channels that had taken it in are on hold, and a force close gets back only a part of the money. Settings, Channel recovery says which can be closed.');
  assert.equal(tile(both).words, 'A payment was cancelled. Close the channels to get this back.');
  assert.match(tile(both).why, /The channels that had taken it in are on hold\. Force close them in Settings, Channel recovery to get the money back, less the network fees\.$/);
  assert.match(tile({ ...MIXED, exit: 'none', channels: MIXED.channels.map(c => ({ ...c, exit: 'none' as const })) }).why,
    /are on hold, and the wallet cannot close them safely right now\./);
  const only = 'This is in more than one channel, and a force close gets back only a part of it.';
  assert.deepEqual([MIXED, both, HELD, STUCK].map(hold => heldPanel(hold).partly), [only, null, null, null]);
  // One that is only being checked beside it can still be closed, or lifted.
  const beside = { ...HELD, channels: [channel(), ...CHECKING.channels] };
  assert.equal(heldPanel(beside).partly, null);
  // What a close returns moves into a channel again, unless another one on hold keeps it out.
  const stay = (hold: FundingHold) => heldPanel(hold).channels[0].stays;
  assert.deepEqual([MIXED, both, beside].map(hold => stay(alone(hold))), [true, true, true]);
  assert.deepEqual([alone(HELD), HELD, MIXED, both].map(stay), [false, false, false, false]);
  const { after } = copy.settings.hold;
  assert.equal(after('25,000 sats', true),
    'This cannot be undone. The money returns to this wallet by itself. It stays on chain while another channel is on hold.');
  assert.equal(after('25,000 sats', false),
    'This cannot be undone. The money returns to this wallet by itself. With 25,000 sats or more, Chicory moves it into a channel again.');
  assert.equal(after(null, true), 'This cannot be undone.');
});

test('a sum the engine has not told yet is not drawn or said as none', () => {
  const tile = holdVisual({ balance: balance({ totalSats: 10_000, availableSats: 10_000 }), fundingHold: UNTOLD })!;
  assert.deepEqual([tile.sats, tile.label, tile.hidden], [0, tile.words, tile.words], 'no amount');
  assert.equal(tile.words, 'A deposit was cancelled. Close the channel to get this back.');
  assert.match(tile.why, /to get the money back, less the network fees\.$/);
  const { figures, channels: [only] } = heldPanel(UNTOLD);
  assert.deepEqual(figures, [{ label: 'On hold', sats: null }, { label: 'Cancelled deposit', sats: 60_000 }]);
  assert.equal(closeTerms(only, null).returns, true);
  assert.doesNotMatch(only.words, /None of your money/);
  assert.equal(onHoldSats({ balance: checking(), fundingHold: { ...CHECKING, sats: undefined } }), 0);
});

test('Home stays lit in honey while a channel is on hold or being checked', () => {
  const snapshot = { wallet: { id: 'w', name: 'w', network: 'mainnet' } as WalletRecord, activity: [], updatedAt: 1 };
  const tint = (fundingHold?: FundingHold) =>
    backdropVisual({ snapshot: { ...snapshot, fundingHold }, stale: false, backupPending: false }).tint;
  assert.equal(tint(), null);
  assert.equal(tint(HELD), 'honey');
  assert.equal(tint(CHECKING), 'honey');
});

test('Send says the held channel as the reason, in honey and with its own glyph', () => {
  const refusal = Object.assign(new Error('This money is on hold.'), { code: 'FUNDS_HELD' });
  const failure = (hold: FundingHold | undefined, sats: Balance) =>
    sendFailure(refusal, { message: refusal.message, amountSats: 50_000, balance: sats, hold });
  assert.deepEqual(failure(HELD, held()), {
    code: 'FUNDS_HELD', message: 'This money is on hold.', target: 'amount', tone: 'honey',
    glyphs: ['onHold'], shake: false, haptic: 'warning',
  });
  assert.deepEqual(failure(CHECKING, checking()).glyphs, ['checking']);
  assert.deepEqual(failure(undefined, held()).glyphs, ['onHold']);
  // The other refusals are what they were.
  for (const [code, glyphs] of [['PRIMARY_DOWN', ['unplug']], ['NO_ROUTE', ['bolt', 'cross']]] as const)
    assert.deepEqual(sendFailure(Object.assign(new Error('x'), { code }), { message: 'x', amountSats: 1, balance: held() }).glyphs, glyphs);
});

test('an amount that the held money would have covered is held, not more than there is', () => {
  assert.equal(amountTone(50_000, held()), 'on-hold');
  assert.equal(amountTone(100_000, held()), 'on-hold');
  assert.equal(amountTone(50_000, checking(), CHECKING), 'being-checked');
  assert.equal(amountTone(10_000, held()), 'plain');
  assert.equal(amountTone(100_001, held()), 'over-total');
  // Money on its way that covers it is still the first thing to say, and
  // without a hold nothing changes.
  assert.equal(amountTone(20_000, held({ totalSats: 115_000, pendingSats: 15_000 })), 'over-spendable');
  assert.equal(amountTone(50_000, balance({ availableSats: 10_000 })), 'over-total');
  assert.equal(amountTone(20_000, balance({ availableSats: 10_000, pendingSats: 15_000 })), 'over-spendable');
  // A refusal puts the same look on the amount, never the clock of money that arrives.
  const refused = (code: string, hold?: FundingHold, sats = held()) =>
    failureTone(sendFailure(Object.assign(new Error('x'), { code }), { message: 'x', amountSats: 50_000, balance: sats, hold }));
  assert.equal(refused('FUNDS_HELD', HELD), 'on-hold');
  assert.equal(refused('FUNDS_HELD', CHECKING, checking()), 'being-checked');
  assert.equal(refused('INSUFFICIENT_FUNDS', undefined, balance({ availableSats: 10_000 })), 'over-total');
  assert.equal(refused('INSUFFICIENT_FUNDS', undefined, balance({ availableSats: 10_000, pendingSats: 60_000 })), 'over-spendable');
});

test('during a hold no amount is said to be covered by money on chain that stays there', () => {
  const stays = held({ totalSats: 130_000, availableSats: 0, pendingSats: 40_000 });
  assert.equal(amountTone(20_000, stays, alone(HELD)), 'on-hold');
  assert.equal(amountWords('on-hold', 20_000, stays, alone(HELD)),
    '0 sats ready to send, 40,000 sats on chain, 90,000 sats on hold.');
  // Also when none of the held money is the wallet's, and while the transfer is being checked.
  const none = balance({ totalSats: 40_000, availableSats: 0, pendingSats: 40_000 });
  assert.equal(amountTone(20_000, none, alone({ ...HELD, sats: 0 })), 'on-hold');
  assert.equal(amountTone(50_000, none, alone({ ...HELD, sats: 0 })), 'over-total');
  assert.equal(amountTone(20_000, none, alone({ ...CHECKING, sats: 0 })), 'being-checked');
  // Where a second channel takes it in, it does arrive.
  assert.equal(amountTone(20_000, stays, HELD), 'over-spendable');
  assert.equal(amountTone(20_000, none), 'over-spendable');
  assert.equal(amountWords('over-total', 50_000, { ...stays, availableSats: 5_000 }, HELD),
    '5,000 sats ready to send, 40,000 sats arriving, 90,000 sats on hold.');
  // Nor does a refusal say that waiting helps, with an amount or without one.
  const refused = (amountSats: number | null, hold: FundingHold) => sendFailure(
    Object.assign(new Error('x'), { code: 'INSUFFICIENT_FUNDS' }), { message: 'x', amountSats, balance: stays, hold }).glyphs;
  for (const amount of [20_000, null]) {
    assert.deepEqual(refused(amount, alone(HELD)), ['bang']);
    assert.deepEqual(refused(amount, HELD), ['clock']);
  }
});

test('Receive shows a request that nobody could pay as the hold, not as something asked wrongly', () => {
  assert.deepEqual(refusalLook('RECEIVE_UNAVAILABLE', 'held'),
    { tone: 'honey', glyph: 'onHold', haptic: 'warning', shake: false });
  assert.equal(refusalLook('RECEIVE_UNAVAILABLE', 'checking').glyph, 'checking');
  // Any other refusal keeps its look, and so does this one without a hold.
  const bang = { tone: 'radish', glyph: 'bang', haptic: 'error', shake: true };
  assert.deepEqual(refusalLook('RECEIVE_UNAVAILABLE'), bang);
  assert.deepEqual(refusalLook('INVALID_AMOUNT', 'held'), bang);
  assert.equal(refusalLook('PRIMARY_DOWN', 'held').glyph, 'unplug');
});

test('an amount past what can be sent names the held part of the balance', () => {
  assert.equal(amountWords('on-hold', 50_000, held()), '10,000 sats ready to send, 90,000 sats on hold.');
  assert.equal(amountWords('being-checked', 50_000, checking(), CHECKING), '10,000 sats ready to send, 90,000 sats being checked.');
  assert.equal(amountWords('over-total', 50_000, balance({ availableSats: 10_000 })), '10,000 sats ready to send.');
  assert.equal(amountWords('over-total', 500_000, held()), copy.amount.overTotal);
});

// --- Settings, Channel recovery

const row = (over: Partial<FundingHold['channels'][number]>) => heldPanel({ ...STUCK, channels: [channel({ exit: 'none', ...over })] }).channels[0];

test('the row in Settings says what is asked of its owner', () => {
  assert.equal(holdValue(undefined), null);
  assert.deepEqual(holdValue(HELD), { words: 'Action needed', look: 'stopped', attention: true, said: 'Action needed' });
  assert.deepEqual(holdValue(STUCK), { words: 'On hold', look: 'stopped', attention: true, said: 'On hold' });
  assert.deepEqual(holdValue(CHECKING), { words: 'Being checked', look: 'seeking', attention: true, said: 'Being checked' });
});

test('Settings says why the channel is on hold, what is in it, and the way out', () => {
  assert.deepEqual(heldPanel(HELD), {
    glyph: 'onHold',
    title: 'Channel on hold',
    why: 'A deposit was cancelled before it confirmed, because its coins were spent elsewhere. This channel had already taken it in, so the wallet put the whole channel on hold.',
    figures: [
      { label: 'On hold', sats: 90_000 },
      { label: 'Cancelled deposit, not in this amount', sats: 60_000 },
    ],
    includes: null,
    partly: null,
    channels: [{
      channelId: CHANNEL, name: null, close: true, sats: 90_000, stays: false,
      words: 'Force close this channel to get the money in it back, less the network fees. Nothing has moved in it since the deposit, so the wallet can return to the state before it.',
      waiting: null,
    }],
  });
  // A payment that was under way keeps waiting with the channel.
  assert.equal(
    heldPanel({ ...HELD, channels: [channel({ paymentsUnderWay: 1 })] }).channels[0].waiting,
    'A payment that was under way in this channel stays open until the hold ends.');
});

test('a figure that still counts the cancelled deposit says so, and how much when that is known', () => {
  const unknown = heldPanel({ ...STUCK, includesCancelled: true, cancelled: { kind: 'transfer' } });
  assert.deepEqual(unknown.figures, [{ label: 'On hold', sats: 90_000 }]);
  assert.deepEqual(unknown.includes, { kind: 'transfer', sats: null });
  const known = heldPanel({ ...STUCK, includesCancelled: true, cancelled: { kind: 'deposit', sats: 60_000 } });
  assert.deepEqual(known.figures, [{ label: 'On hold', sats: 90_000 }]);
  assert.deepEqual(known.includes, { kind: 'deposit', sats: 60_000 });
  const { includes } = copy.settings.hold;
  assert.equal(includes('transfer', null), 'This amount still includes the cancelled transfer. The wallet has no record of how much that was.');
  assert.equal(includes('deposit', '60,000 sats'), 'This amount still includes the cancelled deposit of 60,000 sats.');
});

test('without a way out Settings says why, offers nothing, and does not promise the money back', () => {
  const keep = 'The money stays on hold. Keep this wallet and its backup.';
  assert.equal(row({ blockedBy: 'used-since' }).words,
    `The wallet cannot close this channel safely: payments went through it after the deposit, and the state from before them is no longer valid. ${keep}`);
  assert.equal(row({ blockedBy: 'not-kept' }).words,
    'The wallet cannot close this channel by itself: the deposit was taken in by an older version, which did not keep what a close needs. Your primary node may be able to help: it can close the channel from its side, or export the missing signature for this wallet\u2019s engine.');
  assert.equal(row({ blockedBy: 'earlier-unconfirmed' }).words,
    'The wallet cannot close this channel yet: another transfer in it has to confirm first. Check again after that.');
  assert.equal(row({ blockedBy: 'unproven' }).words,
    `The wallet cannot close this channel yet: your primary node has not confirmed that this is its last state. Check again once it is connected. ${keep}`);
  for (const blockedBy of ['spent', 'other', undefined] as const)
    assert.equal(row({ blockedBy }).words, `The wallet cannot close this channel safely right now. ${keep}`);
  for (const blockedBy of ['used-since', 'not-kept', 'earlier-unconfirmed', 'spent', 'unproven', 'other', undefined] as const) {
    const { close, words } = row({ blockedBy });
    assert.equal(close, false);
    assert.doesNotMatch(words, /lost|get this money back|get them back/i);
  }
  // The word decides, not only the missing reason: a close is offered for `close` alone.
  assert.equal(heldPanel({ ...HELD, channels: [channel({ exit: undefined })] }).channels[0].close, false);
});

test('while a transfer is checked Settings says how far that is, and what most likely follows', () => {
  assert.deepEqual(heldPanel(CHECKING), {
    glyph: 'checking',
    title: 'Channel being checked',
    why: null,
    figures: [{ label: 'Being checked', sats: 90_000 }],
    includes: null,
    partly: null,
    channels: [{
      channelId: CHANNEL, name: null, close: false, sats: null, stays: false,
      words: 'This channel takes no payments while a deposit is being checked. It will probably not confirm, because its coins were spent elsewhere. The other transaction has 2 of 6 confirmations. This is settled in about an hour. If the deposit is cancelled then, the channel goes on hold, and this page says what ends that.',
      waiting: null,
    }],
  });
  const plain: FundingHold = {
    state: 'checking', sats: 90_000, cancelled: { kind: 'transfer' },
    channels: [{ channelId: CHANNEL, state: 'checking', txid: DEPOSIT, conflictTxid: RIVAL }],
  };
  assert.equal(heldPanel(plain).channels[0].words,
    'This channel takes no payments while a transfer is being checked. It will probably not confirm, because its coins were spent elsewhere. This is settled in about an hour. If the transfer is cancelled then, the channel goes on hold, and this page says what ends that.');
});

test('several channels are told apart, each with its own way out or reason', () => {
  const both = heldPanel({
    ...HELD,
    channels: [
      channel(),
      channel({ channelId: '44'.repeat(32), exit: 'none', blockedBy: 'used-since' }),
      { channelId: '55'.repeat(32), state: 'checking', txid: DEPOSIT, conflictTxid: RIVAL, confirmations: 1 },
    ],
  });
  assert.equal(both.title, 'Channels on hold');
  assert.equal(both.why, 'A deposit was cancelled before it confirmed, because its coins were spent elsewhere. These channels had already taken it in, so the wallet put them on hold.');
  assert.deepEqual(both.channels.map(c => c.name), ['Channel 33333333...333333', 'Channel 44444444...444444', 'Channel 55555555...555555']);
  assert.deepEqual(both.channels.map(c => c.close), [true, false, false]);
  assert.match(both.channels[2].words, /1 of 6 confirmations/);
  // One on hold beside one that is only being checked is still one on hold.
  const mixed = heldPanel({ ...HELD, channels: [channel(), ...CHECKING.channels] });
  assert.equal(mixed.title, 'Channel on hold');
  assert.match(mixed.why!, /^A deposit was cancelled .* This channel had already taken it in/);
  assert.equal(mixed.channels.length, 2);
});

test('a channel on hold with none of the money in it is closed to end the hold, and nothing is said to return', () => {
  const empty: FundingHold = { ...HELD, sats: 0 };
  const { figures, channels: [only] } = heldPanel(empty);
  assert.deepEqual(figures, [{ label: 'Cancelled deposit', sats: 60_000 }], 'no line of 0');
  assert.equal(only.close, true);
  assert.equal(closeTerms(only, { channelId: CHANNEL, feeSats: 363, delayBlocks: null }).returns, false);
  assert.equal(only.words, 'None of your money is in this channel. Force close it to end the hold.');
  const tile = holdVisual({ balance: balance(), fundingHold: empty })!;
  assert.equal(tile.sats, 0);
  assert.equal(tile.label, 'A deposit was cancelled. Close its channel to end the hold.');
  assert.match(tile.why, /Force close it in Settings, Channel recovery to end the hold\.$/);
});

test('the terms of a close: an estimate, and a wait the peer set or about a day', () => {
  const [only] = heldPanel(HELD).channels;
  const terms = (over: Partial<ForceCloseQuote> | null, of = only) =>
    closeTerms(of, over && { channelId: CHANNEL, feeSats: 1_234, delayBlocks: null, ...over });
  const told = { words: only.words, returns: true };
  assert.deepEqual(terms({}), { ...told, feeSats: 1_234, time: 'About a day after the close confirms' });
  assert.deepEqual(terms({ delayBlocks: 144 }), { ...told, feeSats: 1_234, time: '144 blocks after the close confirms (about a day)' });
  assert.equal(terms({ delayBlocks: 432 }).time, '432 blocks after the close confirms (about 3 days)');
  assert.equal(terms({ delayBlocks: 18 }).time, '18 blocks after the close confirms (about 3 hours)');
  assert.equal(terms({ delayBlocks: 4 }).time, '4 blocks after the close confirms (about an hour)');
  // Not asked yet, or not answered: the wait is still told.
  assert.deepEqual(terms({ feeSats: null }), terms(null));
  assert.deepEqual(terms(null), { ...told, feeSats: null, time: 'About a day after the close confirms' });
  assert.equal(copy.settings.hold.about('1,234 sats'), 'About 1,234 sats');
});

test('a close that costs all there is in the channel promises nothing back', () => {
  const [only] = heldPanel({ ...HELD, sats: 300 }).channels;
  const at = (feeSats: number | null, of = only) => closeTerms(of, { channelId: CHANNEL, feeSats, delayBlocks: null });
  const eaten = 'The network fees would take all of the money in this channel. A force close only ends the hold.';
  for (const fee of [300, 363]) assert.deepEqual([at(fee).words, at(fee).returns], [eaten, false]);
  for (const fee of [299, null]) assert.deepEqual([at(fee).words, at(fee).returns], [only.words, true]);
  // Of several channels on hold nobody says how much is in which one.
  const [first] = heldPanel({ ...HELD, sats: 300, channels: [channel(), channel({ channelId: '44'.repeat(32) })] }).channels;
  assert.equal(at(363, first).returns, true);
  // Beside one that is only being checked the figure is of the one on hold.
  const [one, other] = heldPanel({ ...HELD, sats: 300, channels: [channel(), ...CHECKING.channels] }).channels;
  assert.deepEqual([at(363, one).words, one.sats, other.sats], [eaten, 300, null]);
});

test('a close that did not start says so, and one that is not known to have started does not say either', () => {
  const refused = closeRefusal(Object.assign(new Error('engine text'), { code: 'FORCE_CLOSE_FAILED' }));
  assert.equal(refused, 'The wallet did not close this channel. Nothing has changed. The reason is in Diagnostics.');
  assert.equal(closeRefusal(Object.assign(new Error('x'), { code: 'CHANNEL_NOT_FOUND' })), refused);
  const unknown = 'It is not known yet whether the force close started. Look here again in a moment before you try once more.';
  assert.equal(closeRefusal(Object.assign(new Error('x'), { code: 'RESULT_UNCERTAIN' })), unknown);
  assert.equal(closeRefusal(new Error('Could not record this device.')), unknown);
});

test('every window has room for the tile between the vessel and the actions', () => {
  for (const height of [320, 340, 375, 430, 480, 568, 640, 844, 900]) {
    const room = stops(height, { top: 0 }, true).home - STATUS_ROW;
    const tight = tightHome(room, true);
    const need = heroBox(1, 1, tight) + HOME.vessel + HOME.row + (tight
      ? 2 * TIGHT_HOME.gap + HOLD_TILE.compact + TIGHT_HOME.rowTop + TIGHT_HOME.rowBottom
      : 2 * HOME.gap + HOLD_TILE.target + HOME.rowBottom);
    assert.ok(room >= need, `${height}: ${need} in ${room}`);
  }
  // With no hold every window is laid out as before: a phone on its side, a
  // small one, and one of today's.
  assert.deepEqual([375, 430, 844].map(height => stops(height, { top: 0 }).home), [247, 302, 422]);
  assert.deepEqual([239, 240, 246].map(room => tightHome(room)), [true, false, false]);
});
