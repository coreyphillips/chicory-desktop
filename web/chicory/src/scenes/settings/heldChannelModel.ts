import type { FundingHold } from '@beignet/wallet-core';
import { copy } from '../../design/copy';
import type { ForceCloseQuote } from '../../services/recovery';
import type { StatusWords } from './hubModel';

/*
 * A channel on hold after a cancelled transfer, or being checked for one, as
 * Channel recovery shows it (REDESIGN.md 6, Settings), as plain data, so each
 * case is a table test: what the row says, what is held and why, and, per
 * channel, the way out or the reason there is none.
 */

const words = copy.settings.hold;

/** What was cancelled, and how much when that is known. */
type Cancelled = {
  kind: FundingHold['cancelled']['kind'];
  sats: number | null;
};

/** One held or checked channel. */
export interface HeldChannelRow {
  channelId: string;
  /** Names it where there are several. */
  name: string | null;
  /** The wallet can close it by itself. */
  close: boolean;
  /** What is in it, or null where that is not known of this channel alone. */
  sats: number | null;
  /** What a close returns stays on chain, since another channel is on hold. */
  stays: boolean;
  /** What can be done, or why nothing can. */
  words: string;
  /** Payments that were under way in it, which wait with it. */
  waiting: string | null;
}

/** All that Channel recovery says of a hold. */
export interface HeldPanel {
  glyph: 'onHold' | 'checking';
  title: string;
  /** Said once, above the channels; while checking each channel says it. */
  why: string | null;
  /** `sats` is null while the engine has not said how much is on hold. */
  figures: { label: string; sats: number | null }[];
  /** Set while the figure still counts what was cancelled. */
  includes: Cancelled | null;
  /** Said where only some of the channels on hold can be closed. */
  partly: string | null;
  channels: HeldChannelRow[];
}

const shortId = (id: string) =>
  id.length > 16 ? `${id.slice(0, 8)}...${id.slice(-6)}` : id;

/** The Channel recovery row's value while a channel is on hold or being checked, or null. */
export function holdValue(hold: FundingHold | undefined): StatusWords | null {
  if (!hold) return null;
  const checking = hold.state === 'checking';
  const said = words.value[checking ? 'checking' : hold.exit ?? 'none'];
  return {
    words: said,
    look: checking ? 'seeking' : 'stopped',
    attention: true,
    said,
  };
}

function rowWords(
  channel: FundingHold['channels'][number],
  kind: Cancelled['kind'],
  sats: number | null,
): string {
  if (channel.state === 'checking')
    return words.checking(kind, channel.confirmations);
  if (channel.exit === 'close')
    return sats === 0 ? words.exitEmpty : words.exit(kind);
  switch (channel.blockedBy) {
    case 'used-since':
    case 'not-kept':
    case 'unproven':
    case 'earlier-unconfirmed':
      return words.blocked[channel.blockedBy](kind);
    default:
      return words.blocked.other();
  }
}

/** What Channel recovery says of `hold`. */
export function heldPanel(hold: FundingHold): HeldPanel {
  const checking = hold.state === 'checking';
  const named = hold.channels.length > 1;
  const held = hold.channels.filter(c => c.state === 'held');
  const several = held.length > 1;
  const { kind } = hold.cancelled;
  const sats = hold.cancelled.sats ?? null;
  // The figure is of all that are on hold, and only 0 says that nothing is.
  const within = several && hold.sats !== 0 ? null : hold.sats ?? null;
  return {
    glyph: checking ? 'checking' : 'onHold',
    title: checking ? words.checkingTitle : words.title(several),
    why: checking ? null : words.why(kind, several),
    figures: [
      ...(hold.sats !== 0
        ? [
            {
              label: checking ? words.checked : words.amount,
              sats: hold.sats ?? null,
            },
          ]
        : []),
      ...(!checking && !hold.includesCancelled && sats !== null
        ? [{ label: words.cancelled(kind, !!hold.sats), sats }]
        : []),
    ],
    includes: hold.includesCancelled ? { kind, sats } : null,
    partly:
      hold.sats !== 0 &&
      hold.exit === 'close' &&
      held.some(channel => channel.exit !== 'close')
        ? words.partly
        : null,
    channels: hold.channels.map(channel => {
      const inIt = channel.state === 'held' ? within : null;
      return {
        channelId: channel.channelId,
        name: named ? words.channel(shortId(channel.channelId)) : null,
        close: channel.state === 'held' && channel.exit === 'close',
        sats: inIt,
        stays: named && !!hold.staysOnChain,
        words: rowWords(channel, kind, inIt),
        waiting: channel.paymentsUnderWay ? words.waiting : null,
      };
    }),
  };
}

/** How long `blocks` take, in words: 6 an hour. */
function about(blocks: number): string {
  const hours = Math.max(1, Math.round(blocks / 6));
  if (hours < 24) return hours === 1 ? 'about an hour' : `about ${hours} hours`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'about a day' : `about ${days} days`;
}

/**
 * What a force close of `channel` costs, how long it takes and whether it
 * returns anything, as far as that is known, and what to say of it.
 */
export function closeTerms(
  channel: HeldChannelRow,
  quote: ForceCloseQuote | null,
): { words: string; returns: boolean; feeSats: number | null; time: string } {
  const blocks = quote?.delayBlocks ?? null;
  const feeSats = quote?.feeSats ?? null;
  const eaten = !!channel.sats && feeSats !== null && channel.sats <= feeSats;
  return {
    words: eaten ? words.eaten : channel.words,
    returns: channel.sats !== 0 && !eaten,
    feeSats,
    time: words.wait(blocks, blocks === null ? '' : about(blocks)),
  };
}

/** The engine's own answers that it did not start the close. */
const REFUSED = new Set([
  'FORCE_CLOSE_FAILED',
  'FORCE_CLOSE_REVOKED',
  'CHANNEL_NOT_FOUND',
  'INVALID_PARAMS',
]);

/** What to say of a force close that did not answer with success. */
export function closeRefusal(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && REFUSED.has(code)
    ? words.refused
    : words.uncertain;
}
