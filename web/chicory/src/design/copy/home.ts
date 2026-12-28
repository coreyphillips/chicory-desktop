import type { FundingHold } from '@beignet/wallet-core';
import { amountIn } from '../../theme';
import type { Unit } from '../../theme';
import { sats } from './shared';

/** What was cancelled: a deposit, a payment, or a transfer that is neither for sure. */
type Cancelled = FundingHold['cancelled']['kind'];

const cancelledSo = (kind: Cancelled, several: boolean) =>
  `A ${kind} was cancelled before it confirmed, because its coins were spent elsewhere. ${
    several
      ? 'The channels that had taken it in are'
      : 'The channel that had taken it in is'
  } on hold`;

/** Home: the balance, the actions under it and the status row. */
export const home = {
  totalBalance: (value: number, unit: Unit) => {
    const amount = amountIn(value, unit);
    return `Total balance ${amount.value} ${amount.suffix}`;
  },
  balanceHidden: 'Balance hidden',
  unitHint: 'Switches between satoshis, the bitcoin sign and BTC.',
  hideHint: 'Masks every amount on screen.',
  showBalance: 'Show balance',
  hideBalance: 'Hide balance',
  switchUnit: 'Switch unit',
  /**
   * What the vessel says: nothing about arriving when nothing is, money on
   * hold only while a channel is (or is being checked), and money out of reach
   * only when a reserve cannot explain it. `stays`: a channel on hold keeps
   * what is on chain there, so it does not arrive.
   */
  split: (
    available: number,
    arriving: number,
    unreachable = 0,
    onHold = 0,
    checking = false,
    stays = false,
  ) =>
    [
      `${sats(available)} ready to send`,
      arriving > 0
        ? `${sats(arriving)} ${stays ? 'on chain' : 'arriving'}`
        : '',
      onHold > 0
        ? `${sats(onHold)} ${checking ? 'being checked' : 'on hold'}`
        : '',
      unreachable > 0 ? `${sats(unreachable)} out of reach` : '',
    ]
      .filter(Boolean)
      .join(', '),
  /**
   * Why part of the balance cannot be sent, which the vessel's value says
   * and its unplug whispers. Figures are left to the label.
   */
  outOfReach:
    'Part of the balance is in a channel that is not connected right now. It can be sent once the channel reconnects.',
  /**
   * Part of the balance cannot be sent with the primary connected: a
   * channel's reserve, or a channel with another peer. The totals do not
   * say which, so neither is claimed.
   */
  heldBack:
    'Part of the balance cannot be sent right now. A channel keeps some in reserve, and a channel with another node needs that node online.',
  /**
   * A channel that takes no payments because of a transfer it had already
   * taken in, whose coins were spent elsewhere. `kind` is what was cancelled,
   * as far as the wallet knows, and `several` that more than one channel is on
   * hold for it. Nobody is named as having done it, and the money is promised
   * back only where a close returns it (`close`), or some of it (`part`).
   */
  hold: {
    /** Whispered by the tile, and heard after its figure. */
    words: {
      checking: (kind: Cancelled) =>
        `Being checked. A ${kind} will probably not confirm.`,
      close: (kind: Cancelled, several: boolean) =>
        `A ${kind} was cancelled. Close the ${
          several ? 'channels' : 'channel'
        } to get this back.`,
      /** Only some of the channels can be closed. */
      part: (kind: Cancelled) =>
        `A ${kind} was cancelled. Closing a channel gets back only a part of this.`,
      /** The channel can be closed, and nothing in it is the wallet's. */
      empty: (kind: Cancelled) =>
        `A ${kind} was cancelled. Close its channel to end the hold.`,
      none: (kind: Cancelled) =>
        `A ${kind} was cancelled. This has to wait for now.`,
    },
    /** The whole reason, which the vessel says and the start announces. */
    why: {
      checking: (kind: Cancelled) =>
        `A channel takes no payments while a ${kind} is being checked. It will probably not confirm, because its coins were spent elsewhere. This is settled in about an hour.`,
      close: (kind: Cancelled, several: boolean) =>
        `${cancelledSo(kind, several)}. Force close ${
          several ? 'them' : 'it'
        } in Settings, Channel recovery to get the money back, less the network fees.`,
      part: (kind: Cancelled) =>
        `${cancelledSo(
          kind,
          true,
        )}, and a force close gets back only a part of the money. Settings, Channel recovery says which can be closed.`,
      empty: (kind: Cancelled, several: boolean) =>
        `${cancelledSo(kind, several)}. Force close ${
          several ? 'them' : 'it'
        } in Settings, Channel recovery to end the hold.`,
      none: (kind: Cancelled, several: boolean) =>
        `${cancelledSo(kind, several)}, and the wallet cannot close ${
          several ? 'them' : 'it'
        } safely right now. Settings, Channel recovery says why.`,
    },
    /** Money on chain meanwhile does not move into the channel. */
    waits: (checking: boolean) =>
      `It stays on chain while the channel is ${
        checking ? 'being checked' : 'on hold'
      }.`,
    hint: 'Opens Settings, Channel recovery.',
  },
  send: 'Send',
  sendHint: 'Paste or scan a payment request.',
  receive: 'Receive',
  receiveHint: 'Creates a request others can pay.',
  scan: 'Scan a payment request',
  scanHint: 'Opens the camera to read a QR code.',
  settings: 'Settings',
  close: 'Close',
  activity: 'Activity',
  refresh: 'Refresh wallet',
  /** The shield tile, which leads to the recovery phrase in Settings. */
  backupHint: 'Opens Settings to reveal and save it.',
  /**
   * Why the vessel's money waits, in words, after the engine's own notes on
   * the wallet's funding. Figures are left to the vessel's label.
   */
  vesselWait: {
    arriving: 'On its way.',
    belowFloor:
      'Below the channel floor. It moves into the channel once more arrives.',
    moving: 'Moving into the channel now.',
    feeWait: 'Waiting for a lower network fee to move it into the channel.',
    failed: 'Moving it into the channel failed. Retrying.',
    confirming: 'It moves into the channel once the current transfer confirms.',
    conflicted:
      "A payer's funding was spent elsewhere. Your balance is being restored. Nothing of yours is lost.",
    reverted:
      "Your balance was restored after a payer's funding was spent elsewhere. Nothing of yours was lost.",
    unpaired: "Moving. A payer's transfer locks after three confirmations.",
  },
};

/** How the wallet is doing, which the status row and the mark carry. */
export const health = {
  fresh: 'Connected.',
  reconnecting: 'Reconnecting to your wallet.',
  refreshFailed: 'The last refresh did not complete.',
  /**
   * What the refresh notice above Home used to say, word for word. The mark
   * speaks it now, and a long press on the mark shows it.
   */
  refreshFailedDetail: (error: string) =>
    `Could not refresh. Showing the last known state. ${error}`,
  stale: 'Balance not confirmed recently.',
  staleAction: 'Balance not confirmed recently. Refreshing now.',
  /** With several primaries, how many of them answer. */
  primariesCount: (connected: number, total: number) =>
    `${connected} of ${total} primaries connected.`,
  cached: 'Showing the last saved balance until the wallet answers.',
  setupPending: 'Lightning setup is in progress.',
  setupReady: 'Lightning is ready.',
  setupFailed: 'Lightning setup did not finish. Retry it in Settings.',
  testNetwork: (network: string) =>
    `${network} is a test network. Its coins have no value.`,
  backupPending: 'Save your recovery phrase.',
};
