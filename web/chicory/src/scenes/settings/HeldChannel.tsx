import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import type { FundingHold } from '@beignet/wallet-core';
import { announce } from '../../design/announce';
import { copy } from '../../design/copy';
import { haptics } from '../../design/haptics';
import { recordDiagnostic } from '../../services/diagnosticLog';
import type {
  ChannelRecoveryAdapter,
  ForceCloseQuote,
} from '../../services/recovery';
import { errorMessage } from '../../services/useWalletSession';
import { space } from '../../theme';
import type { Unit } from '../../theme';
import { CHANNEL_FLOOR_SATS } from '../home/visual';
import { errorCode } from '../send/model';
import { amountText } from './EmptyWallet';
import { closeRefusal, closeTerms, heldPanel } from './heldChannelModel';
import { HoldConfirm } from './HoldConfirm';
import { Body, Line, Note, Section } from './ui';

const words = copy.settings.hold;

/**
 * A channel on hold after a cancelled transfer, or being checked for one, at
 * the head of Channel recovery (REDESIGN.md 6, Settings): what is held, why,
 * and what ends it. The wallet can close the channel by itself only where the
 * engine says so (`exit: 'close'`); then the price, the wait and the hold that
 * starts it are here, and otherwise the reason there is no way out yet, with no
 * control that would fail.
 *
 * It stays drawn while the row is open, so that what a close answered can still
 * be read once the hold itself has gone.
 */
export function HeldChannel({
  hold,
  adapter,
  unit,
  symbol,
  onRefresh,
}: {
  hold: FundingHold | undefined;
  adapter: Pick<
    ChannelRecoveryAdapter,
    'quoteForceClose' | 'executeForceClose'
  >;
  unit: Unit;
  symbol: boolean;
  /** Reads the wallet again, which is what ends the hold on screen. */
  onRefresh: () => unknown;
}) {
  // What each close would cost: null once it could not be worked out.
  const [quotes, setQuotes] = useState<Record<string, ForceCloseQuote | null>>(
    {},
  );
  // The channel whose close is on its way, those that were closed, and the
  // last one that was not, or not for sure.
  const [starting, setStarting] = useState<string | null>(null);
  const [started, setStarted] = useState<{ id: string; returns: boolean }[]>(
    [],
  );
  const [failed, setFailed] = useState<{ id: string; said: string } | null>(
    null,
  );
  // Counts the closes that did not start, each of which gives the hold back.
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const panel = hold ? heldPanel(hold) : null;
  const closable = (panel?.channels ?? [])
    .filter(channel => channel.close)
    .map(channel => channel.channelId)
    .join(' ');
  useEffect(() => {
    let active = true;
    for (const id of closable.split(' ').filter(Boolean)) {
      const keep = (quote: ForceCloseQuote | null) => {
        if (active) setQuotes(old => ({ ...old, [id]: quote }));
      };
      adapter.quoteForceClose(id).then(keep, () => keep(null));
    }
    return () => {
      active = false;
    };
  }, [adapter, closable]);

  async function close(id: string, returns: boolean) {
    if (starting) return;
    setStarting(id);
    setFailed(null);
    try {
      await adapter.executeForceClose(id);
      haptics.success();
      announce(words.started(returns), { assertive: true });
      if (mounted.current) setStarted(old => [...old, { id, returns }]);
    } catch (reason) {
      haptics.error();
      recordDiagnostic({
        phase: 'ui',
        code: errorCode(reason) || undefined,
        message: errorMessage(reason),
      });
      if (mounted.current) {
        setFailed({ id, said: closeRefusal(reason) });
        setAttempt(count => count + 1);
      }
    }
    if (mounted.current) setStarting(null);
    await onRefresh();
  }

  const amount = (sats: number) => amountText(sats, unit, symbol);
  const onHold = (id: string) =>
    !!hold?.channels.some(({ channelId }) => channelId === id);
  return (
    <>
      {panel ? (
        <Section glyph={panel.glyph} title={panel.title} tone="honey">
          {panel.why ? <Body>{panel.why}</Body> : null}
          {panel.figures.map(({ label, sats }) => (
            <Line
              key={label}
              label={label}
              value={sats === null ? words.unknown : amount(sats)}
              said={sats === null ? undefined : copy.amount.spoken(sats)}
            />
          ))}
          {panel.partly ? <Body>{panel.partly}</Body> : null}
          {panel.includes ? (
            <Body>
              {words.includes(
                panel.includes.kind,
                panel.includes.sats === null
                  ? null
                  : amount(panel.includes.sats),
              )}
            </Body>
          ) : null}
          {panel.channels.map(channel => {
            const quote = quotes[channel.channelId];
            const terms = closeTerms(channel, quote ?? null);
            const offered =
              channel.close &&
              !started.some(({ id }) => id === channel.channelId);
            return (
              <View
                key={channel.channelId}
                testID={`held-${channel.channelId}`}
                style={styles.channel}
              >
                {channel.name ? <Body>{channel.name}</Body> : null}
                <Body>{terms.words}</Body>
                {channel.waiting ? <Body>{channel.waiting}</Body> : null}
                {offered && starting === channel.channelId ? (
                  <Note tone="pending">{words.starting}</Note>
                ) : null}
                {offered && !starting ? (
                  <>
                    {channel.sats !== 0 ? (
                      <Line
                        label={words.fees}
                        value={
                          quote === undefined
                            ? words.feesReading
                            : terms.feeSats === null
                            ? words.unknown
                            : words.about(amount(terms.feeSats))
                        }
                        said={
                          terms.feeSats === null
                            ? undefined
                            : words.about(copy.amount.spoken(terms.feeSats))
                        }
                      />
                    ) : null}
                    {terms.returns ? (
                      <Line label={words.time} value={terms.time} />
                    ) : null}
                    <Note tone="warning">
                      {words.after(
                        terms.returns ? amount(CHANNEL_FLOOR_SATS) : null,
                        channel.stays,
                      )}
                    </Note>
                    <HoldConfirm
                      key={attempt}
                      label={words.button}
                      hint={words.buttonHint}
                      onCommit={() =>
                        void close(channel.channelId, terms.returns)
                      }
                    />
                  </>
                ) : null}
              </View>
            );
          })}
        </Section>
      ) : null}
      {started.length > 0 ? (
        <Note tone="success">
          {words.started(started.some(({ returns }) => returns))}
        </Note>
      ) : null}
      {!failed ? null : onHold(failed.id) ? (
        <Note tone="error">{failed.said}</Note>
      ) : (
        <Note>{words.over}</Note>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  channel: { gap: space.md },
});
