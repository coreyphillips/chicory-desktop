import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { announce } from '../../design/announce';
import { haptics } from '../../design/haptics';
import type {
  ChannelRecoveryAdapter,
  DetailedRecoveryStatus,
  GuardianCandidate,
  RecoveryMode,
  SelfCloseQuote,
} from '../../services/recovery';
import { space } from '../../theme';
import { HoldConfirm } from './HoldConfirm';
import {
  Action,
  Body,
  CopyLine,
  Field,
  Line,
  Link,
  Note,
  Section,
  Toggle,
} from './ui';

function formatSats(value: number): string {
  return `${Math.round(value).toLocaleString('en-US')} sats`;
}

function shortId(value: string): string {
  return value.length > 16 ? `${value.slice(0, 8)}...${value.slice(-6)}` : value;
}

function modeLabel(mode: RecoveryMode): string {
  switch (mode) {
    case 'quorum':
      return 'Quorum guardians (2-of-3)';
    case 'async-remote':
      return 'Async guardians (2-of-3)';
    case 'peer-storage':
      return 'Peer storage';
    case 'off':
      return 'Off';
  }
}

function isPlainNodeUri(value: string): boolean {
  return /^[0-9a-fA-F]{66}@(\[[0-9a-fA-F:]+\]|[^:\s@/]+):(\d{1,5})$/.test(value.trim());
}

/**
 * Channel recovery panel shared across Umbrel, Desktop, and Mobile Settings.
 * Covers Tier 2 peer-storage capsule restore, guided cooperative close-to-self
 * for held channels, and Tier 3 Quorum Guardian (2-of-3) setup, live resume,
 * rotation, and optional guardian hosting.
 */
export function ChannelRecoveryPanel({
  adapter,
  onRefresh,
}: {
  adapter: ChannelRecoveryAdapter;
  onRefresh?: () => Promise<void> | void;
}) {
  const [status, setStatus] = useState<DetailedRecoveryStatus | null>(null);
  const [candidates, setCandidates] = useState<GuardianCandidate[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Guided cooperative close-to-self state for held (restoreRecencyUnproven) channels.
  const [closeQuote, setCloseQuote] = useState<SelfCloseQuote | null>(null);

  // Quorum guardian configuration / rotation editor.
  const [editingGuardians, setEditingGuardians] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [targetMode, setTargetMode] = useState<'quorum' | 'async-remote'>('quorum');
  const [slots, setSlots] = useState<[string, string, string]>(['', '', '']);
  const [resolvingSlot, setResolvingSlot] = useState<number | null>(null);

  // Static Channel Backup fallback disclosure.
  const [showScb, setShowScb] = useState(false);
  const [scbExport, setScbExport] = useState('');
  const [scbInput, setScbInput] = useState('');

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const next = await adapter.getDetailedRecoveryStatus();
        if (!mounted.current) return;
        setStatus(next);
        if (next.guardians.length === 3) {
          setSlots(prev =>
            prev.every(s => !s.trim())
              ? [next.guardians[0], next.guardians[1], next.guardians[2]]
              : prev,
          );
        }
        if (adapter.getGuardianCandidates) {
          const list = await adapter.getGuardianCandidates().catch(() => []);
          if (mounted.current) setCandidates(list);
        }
      } catch (e) {
        if (mounted.current && !quiet) {
          setError(e instanceof Error ? e.message : 'Could not read channel recovery status.');
        }
      } finally {
        if (mounted.current && !quiet) setLoading(false);
      }
    },
    [adapter],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Poll quietly while peer-storage auto-apply or guardian restore is active.
  useEffect(() => {
    if (!status) return;
    const active =
      status.importPending ||
      status.state === 'restoring' ||
      status.autoApply.phase === 'settling' ||
      status.autoApply.phase === 'applying';
    if (!active) return;
    const timer = setInterval(() => {
      void load(true);
    }, 3000);
    return () => clearInterval(timer);
  }, [status, load]);

  const runAction = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await work();
      if (mounted.current) {
        await load(true);
        await onRefresh?.();
      }
    } catch (e) {
      haptics.error();
      if (mounted.current) {
        setError(e instanceof Error ? e.message : 'Could not complete the recovery action.');
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const capsuleGuardiansCount = status?.capsules.best?.guardians.length ?? 0;
  const canAdoptCapsuleGuardians =
    status?.mode === 'peer-storage' && capsuleGuardiansCount === 3;
  const guardianRestoreReady = status?.state === 'restore-required';

  const commitLiveGuardianRestore = () => {
    void runAction(async () => {
      if (canAdoptCapsuleGuardians) {
        await adapter.adoptCapsuleGuardians('quorum');
      }
      const result = await adapter.restoreFromGuardians();
      haptics.success();
      const message = result.exact
        ? 'Live channels restored through Quorum Guardians. You can spend and receive on your existing channels now.'
        : 'Guardian restore completed. Refreshing wallet state.';
      setNotice(message);
      announce(message, { assertive: true });
    });
  };

  const commitCapsuleRestore = () => {
    void runAction(async () => {
      const result = await adapter.restoreFromCapsule(false);
      haptics.success();
      const message =
        result.tier === 1
          ? 'Channel list restored. Peers will safely close channels back to your on-chain balance.'
          : 'Primary node backup applied. Existing balances are restored; close and reopen held channels to resume sending and receiving.';
      setNotice(message);
      announce(message, { assertive: true });
    });
  };

  const requestSelfCloseQuote = (channelId: string) => {
    void runAction(async () => {
      const quote = await adapter.quoteSelfClose(channelId);
      if (mounted.current) setCloseQuote(quote);
    });
  };

  const commitSelfClose = () => {
    if (!closeQuote) return;
    const target = closeQuote;
    void runAction(async () => {
      await adapter.executeSelfClose(target.channelId, target.address);
      if (mounted.current) setCloseQuote(null);
      haptics.success();
      const message =
        'Cooperative close started to this wallet. Once confirmed, Chicory will open a fresh spendable channel automatically.';
      setNotice(message);
      announce(message, { assertive: true });
    });
  };

  const setSlot = (index: 0 | 1 | 2, value: string) => {
    setSlots(prev => {
      const next: [string, string, string] = [prev[0], prev[1], prev[2]];
      next[index] = value;
      return next;
    });
  };

  const resolveSlot = async (index: 0 | 1 | 2) => {
    if (!adapter.resolveGuardian || busy || resolvingSlot !== null) return;
    const raw = slots[index].trim();
    if (!raw) return;
    setResolvingSlot(index);
    setError('');
    try {
      const resolved = await adapter.resolveGuardian(raw);
      if (mounted.current) {
        setSlot(index, resolved.entry);
        setNotice(`Resolved guardian ${shortId(resolved.guardianId)}.`);
      }
    } catch (e) {
      if (mounted.current) {
        setError(e instanceof Error ? e.message : 'Could not resolve guardian node URI.');
      }
    } finally {
      if (mounted.current) setResolvingSlot(null);
    }
  };

  const saveGuardians = () => {
    const cleaned = slots.map(s => s.trim());
    if (cleaned.some(s => !s)) {
      setError('Enter all three guardian entries first.');
      return;
    }
    void runAction(async () => {
      if (rotating && adapter.rotateGuardians) {
        await adapter.rotateGuardians(cleaned);
        setNotice('Guardian set rotated without closing channels.');
      } else {
        await adapter.updateRecoverySettings({
          recoveryMode: targetMode,
          recoveryGuardians: cleaned,
        });
        setNotice(
          targetMode === 'quorum'
            ? 'Quorum Guardians enabled. Every channel update now commits to 2 of 3 guardians before sending.'
            : 'Async Guardians enabled for this wallet.',
        );
      }
      if (mounted.current) {
        setEditingGuardians(false);
        setRotating(false);
      }
      haptics.success();
    });
  };

  const toggleGuardianServe = (next: boolean) => {
    void runAction(async () => {
      await adapter.updateRecoverySettings({ guardianServe: next });
      setNotice(
        next
          ? 'This wallet now serves as a bolt8 guardian for your other Chicory devices.'
          : 'Guardian hosting disabled for this wallet.',
      );
    });
  };

  const exportScb = () => {
    if (!adapter.getStaticChannelBackup) return;
    void runAction(async () => {
      const result = await adapter.getStaticChannelBackup!();
      if (mounted.current) setScbExport(result.encoded);
    });
  };

  const restoreScb = () => {
    if (!adapter.restoreStaticChannelBackup || !scbInput.trim()) return;
    void runAction(async () => {
      await adapter.restoreStaticChannelBackup!(scbInput.trim());
      if (mounted.current) setScbInput('');
      setNotice('Static channel backup applied. Connected peers will safely close channels back to your on-chain balance.');
      haptics.success();
    });
  };

  if (loading && !status) {
    return <Body>Reading channel recovery status...</Body>;
  }

  if (!status) {
    return (
      <View style={styles.stack}>
        {error ? <Note tone="error">{error}</Note> : null}
        <Action label="Retry" glyph="refresh" tone="quiet" onPress={() => void load()} />
      </View>
    );
  }

  return (
    <View style={styles.stack}>
      <Line label="Protection mode" value={modeLabel(status.mode)} />
      <Line label="Recovery state" value={status.state} />

      {status.state === 'fenced' ? (
        <Note tone="error" glyph="alert">
          Another device took over this wallet through its guardians. Channel changes are frozen on this device so an older state can never be broadcast.
        </Note>
      ) : null}

      {status.state === 'restart-required' ? (
        <Note tone="warning" glyph="restore">
          Recovered channel state was installed. Reopen this wallet to resume on the restored database.
        </Note>
      ) : null}

      {status.importPending && !canAdoptCapsuleGuardians ? (
        <Note tone="pending" glyph="restore">
          {status.autoApply.phase === 'settling'
            ? 'Backup received from primary node. Verifying latest checkpoint...'
            : status.autoApply.phase === 'applying'
              ? 'Installing recovered channel balances from primary node...'
              : status.autoApply.phase === 'refused'
                ? status.autoApply.lastReason ||
                  'Automatic peer recovery could not install this backup safely.'
                : 'Waiting for the primary node to return your encrypted channel backup...'}
        </Note>
      ) : null}

      {canAdoptCapsuleGuardians || guardianRestoreReady ? (
        <Section>
          <Note tone="warning" glyph="shield">
            {canAdoptCapsuleGuardians
              ? 'Live channel backup found (3 Quorum Guardians). Restoring through your guardians fences any old device and resumes spending and receiving on your existing channels without closing them.'
              : 'Your 3 Quorum Guardians hold existing channel state for this recovery phrase. Confirm below to fence any old device and resume live channels.'}
          </Note>
          <HoldConfirm
            label="Hold to restore live channels"
            hint="Takes over the guardian writer epoch, fences any previous device, and resumes spending and receiving on existing channels"
            onCommit={commitLiveGuardianRestore}
          />
        </Section>
      ) : null}

      {status.mode === 'peer-storage' &&
      !canAdoptCapsuleGuardians &&
      status.capsules.candidates > 0 &&
      status.capsules.best &&
      status.heldChannels.length === 0 &&
      status.channels.length === 0 ? (
        <Section>
          <Note tone="info" glyph="restore">
            {`Primary node returned a channel backup (${status.capsules.best.channelCount} channel${
              status.capsules.best.channelCount === 1 ? '' : 's'
            }). Apply it to restore channel balances without force-closing.`}
          </Note>
          <HoldConfirm
            label="Hold to apply primary node backup"
            hint="Installs the recovered channel state from the primary node"
            onCommit={commitCapsuleRestore}
          />
        </Section>
      ) : null}

      {status.heldChannels.length > 0 ? (
        <Section>
          <Note tone="warning" glyph="bolt">
            {`${status.heldChannels.length} restored channel${
              status.heldChannels.length === 1 ? ' is' : 's are'
            } held because peer storage or a backup file cannot prove latest state without Quorum Guardians. Your balance is preserved, but new sends and receives are paused until the channel is cooperatively closed and reopened.`}
          </Note>
          {status.heldChannels.map(channel => (
            <View key={channel.channelId} style={styles.channelCard}>
              <Line
                label={`Channel ${shortId(channel.channelId)}`}
                value={
                  channel.localBalanceSats !== undefined
                    ? formatSats(channel.localBalanceSats)
                    : channel.status
                }
              />
              {closeQuote && closeQuote.channelId === channel.channelId ? (
                <View style={styles.stack}>
                  <Line label="Returns to this wallet" value={formatSats(closeQuote.payoutSats)} />
                  <Line label="Estimated close fee" value={formatSats(closeQuote.feeSats)} />
                  <Note tone="warning" glyph="alert">
                    Closing accepts that a peer could hold a newer state than this backup. Funds return to this wallet so Chicory can open a fresh spendable channel automatically.
                  </Note>
                  <HoldConfirm
                    label="Hold to close and reopen channel"
                    hint="Cooperatively closes this held channel back to your own wallet address"
                    onCommit={commitSelfClose}
                  />
                  <Link
                    label="Cancel close"
                    disabled={busy}
                    onPress={() => setCloseQuote(null)}
                  />
                </View>
              ) : (
                <Action
                  label="Close and reopen to spend again"
                  glyph="swap"
                  tone="primary"
                  busy={busy}
                  onPress={() => requestSelfCloseQuote(channel.channelId)}
                />
              )}
            </View>
          ))}
        </Section>
      ) : null}

      <Section>
        {status.mode === 'quorum' ? (
          <Note tone="success" glyph="shield">
            Quorum Guardians (2-of-3) are active. Every channel update commits to a quorum before sending, so importing your recovery phrase on a new device resumes live spending and receiving without closing channels.
          </Note>
        ) : (
          <Note tone="info" glyph="shield">
            Peer storage restores channel balances without force-closing, but pauses new sends until channels are reopened. Add 3 Quorum Guardians to make seed-only restore resume live spending and receiving automatically.
          </Note>
        )}

        {status.guardians.length > 0 && !editingGuardians ? (
          <View style={styles.stack}>
            {status.guardians.map((entry, idx) => (
              <CopyLine
                key={entry}
                label={`Guardian ${idx + 1}`}
                value={entry}
                copyLabel={`Copy guardian ${idx + 1}`}
                copiedLabel={`Guardian ${idx + 1} copied`}
              />
            ))}
          </View>
        ) : null}

        {editingGuardians ? (
          <View style={styles.stack}>
            <Body>
              {rotating
                ? 'Enter 3 new guardian entries (<64-hex-pubkey>@<url>) or paste a Beignet node URI (<66-hex>@host:port) and tap Resolve.'
                : 'Enter 3 independent guardian entries (<64-hex-pubkey>@<https/bolt8 url>) or paste a Beignet node URI (<66-hex>@host:port) and tap Resolve.'}
            </Body>
            {([0, 1, 2] as const).map(idx => (
              <View key={idx} style={styles.slotGroup}>
                <Field
                  label={`Guardian ${idx + 1}`}
                  value={slots[idx]}
                  onChangeText={val => setSlot(idx, val)}
                  mono
                  multiline
                  autoCapitalize="none"
                  editable={!busy && resolvingSlot === null}
                  placeholder="64-hex-pubkey@https://... or nodeId@host:port"
                />
                {adapter.resolveGuardian && isPlainNodeUri(slots[idx]) ? (
                  <Link
                    label={resolvingSlot === idx ? 'Resolving node...' : 'Resolve Lightning node to bolt8 guardian'}
                    disabled={busy || resolvingSlot !== null}
                    onPress={() => void resolveSlot(idx)}
                  />
                ) : null}
              </View>
            ))}

            {candidates.length > 0 ? (
              <View style={styles.stack}>
                <Body>Local guardians hosted on this device:</Body>
                {candidates.map(candidate => (
                  <Link
                    key={candidate.entry}
                    label={`Use ${candidate.name} (${candidate.network})`}
                    disabled={busy}
                    onPress={() => {
                      const emptyIndex = slots.findIndex(s => !s.trim());
                      if (emptyIndex >= 0 && emptyIndex <= 2) {
                        setSlot(emptyIndex as 0 | 1 | 2, candidate.entry);
                      }
                    }}
                  />
                ))}
              </View>
            ) : null}

            {!rotating ? (
              <Toggle
                label="Strict quorum (live channel resume)"
                accessibilityLabel="Require 2-of-3 quorum before sending so restored channels resume live"
                value={targetMode === 'quorum'}
                disabled={busy}
                onValueChange={next => setTargetMode(next ? 'quorum' : 'async-remote')}
              />
            ) : null}

            <Action
              label={rotating ? 'Rotate guardian set' : 'Enable Quorum Guardians'}
              glyph="shield"
              busy={busy}
              disabled={slots.some(s => !s.trim())}
              onPress={saveGuardians}
            />
            <Link
              label="Cancel"
              disabled={busy}
              onPress={() => {
                setEditingGuardians(false);
                setRotating(false);
                setError('');
              }}
            />
          </View>
        ) : (
          <View style={styles.stack}>
            {status.mode !== 'quorum' ? (
              <Action
                label="Set up Quorum Guardians (2-of-3)"
                glyph="shield"
                tone="quiet"
                busy={busy}
                onPress={() => {
                  setRotating(false);
                  setTargetMode('quorum');
                  setEditingGuardians(true);
                }}
              />
            ) : status.guardianRotationAvailable !== false && adapter.rotateGuardians ? (
              <Action
                label="Rotate guardians"
                glyph="refresh"
                tone="quiet"
                busy={busy}
                onPress={() => {
                  setRotating(true);
                  setSlots(['', '', '']);
                  setEditingGuardians(true);
                }}
              />
            ) : null}
          </View>
        )}

        {status.guardianHostingAvailable ? (
          <Toggle
            label="Host a guardian on this node"
            accessibilityLabel="Serve encrypted recovery storage over bolt8 for your other Chicory wallets"
            value={status.guardianServe === true}
            disabled={busy}
            onValueChange={toggleGuardianServe}
          />
        ) : null}
      </Section>

      {adapter.getStaticChannelBackup ? (
        <View style={styles.stack}>
          <Link
            label={showScb ? 'Hide static channel backup' : 'Static channel backup (emergency fallback)'}
            disabled={busy}
            onPress={() => setShowScb(value => !value)}
          />
          {showScb ? (
            <Section>
              <Body>
                If your primary node is permanently unreachable, a static channel backup asks peers to force-close channels back to your on-chain wallet.
              </Body>
              <Action
                label="Show static channel backup"
                glyph="key"
                tone="quiet"
                busy={busy}
                onPress={exportScb}
              />
              {scbExport ? (
                <CopyLine
                  label="Static channel backup"
                  value={scbExport}
                  copyLabel="Copy static channel backup"
                  copiedLabel="Static channel backup copied"
                />
              ) : null}
              {adapter.restoreStaticChannelBackup ? (
                <>
                  <Field
                    label="Restore from static channel backup"
                    value={scbInput}
                    onChangeText={setScbInput}
                    mono
                    multiline
                    autoCapitalize="none"
                    editable={!busy}
                    placeholder="beignet-scb-v1:..."
                  />
                  <Action
                    label="Trigger safe peer close"
                    glyph="restore"
                    tone="quiet"
                    busy={busy}
                    disabled={!scbInput.trim()}
                    onPress={restoreScb}
                  />
                </>
              ) : null}
            </Section>
          ) : null}
        </View>
      ) : null}

      {notice ? <Note tone="success">{notice}</Note> : null}
      {error ? <Note tone="error">{error}</Note> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.md },
  channelCard: { gap: space.sm },
  slotGroup: { gap: space.xs },
});
