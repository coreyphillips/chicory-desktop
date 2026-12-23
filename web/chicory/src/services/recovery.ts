import type { WalletAdapter } from './wallet';

export type RecoveryMode = 'off' | 'peer-storage' | 'async-remote' | 'quorum';

export interface CapsuleGuardianLocator {
  guardianId: string;
  transports: Array<{ type: string; url: string }>;
}

export interface RecoveryChannelDetail {
  channelId: string;
  status: string;
  localBalanceSats?: number;
  capacitySats?: number;
  restoreRecencyUnproven: boolean;
  reestablishRecencyUnproven: boolean;
  reestablishSecretMissing: boolean;
  restoreRevokedRisk: boolean;
  fundingUnidentified: boolean;
}

export interface DetailedRecoveryStatus {
  mode: RecoveryMode;
  state: 'disabled' | 'running' | 'restore-required' | 'restoring' | 'restart-required' | 'fenced';
  importPending: boolean;
  importComplete: boolean;
  autoApply: {
    enabled: boolean;
    phase: 'idle' | 'settling' | 'applying' | 'applied' | 'refused';
    lastReason: string | null;
  };
  capsules: {
    candidates: number;
    best: {
      fromPeer: string;
      channelCount: number;
      writerEpoch: string;
      latestSequence: string;
      guardians: CapsuleGuardianLocator[];
    } | null;
  };
  guardians: string[];
  guardianServe?: boolean;
  guardianHostingAvailable?: boolean;
  guardianRotationAvailable?: boolean;
  channels: RecoveryChannelDetail[];
  heldChannels: RecoveryChannelDetail[];
}

export interface SelfCloseQuote {
  channelId: string;
  address: string;
  localSats: number;
  feeSats: number;
  payoutSats: number;
}

export interface ResolvedGuardian {
  guardianId: string;
  url: string;
  entry: string;
  maxCiphertextBytes?: number;
}

export interface GuardianCandidate {
  id: string;
  name: string;
  network: string;
  entry: string;
}

export interface RecoveryRestoreResult {
  exact?: boolean;
  framesApplied?: number;
  guardiansRepaired?: number;
  epoch?: string;
  tier?: 1 | 2;
  channelCount?: number;
  restartRequired?: boolean;
  resumed?: boolean;
}

export interface ChannelRecoveryAdapter {
  getDetailedRecoveryStatus(): Promise<DetailedRecoveryStatus>;
  adoptCapsuleGuardians(mode?: 'quorum' | 'async-remote'): Promise<void>;
  restoreFromGuardians(): Promise<RecoveryRestoreResult>;
  restoreFromCapsule(unfenced?: boolean): Promise<RecoveryRestoreResult>;
  updateRecoverySettings(input: {
    recoveryMode?: RecoveryMode;
    recoveryGuardians?: string[];
    guardianServe?: boolean;
  }): Promise<void>;
  rotateGuardians?(guardians: string[]): Promise<{ generation?: string; retired?: number }>;
  resolveGuardian?(uri: string): Promise<ResolvedGuardian>;
  getGuardianCandidates?(): Promise<GuardianCandidate[]>;
  quoteSelfClose(channelId: string): Promise<SelfCloseQuote>;
  executeSelfClose(channelId: string, address: string): Promise<{ txid?: string }>;
  getStaticChannelBackup?(): Promise<{ encoded: string }>;
  restoreStaticChannelBackup?(encoded: string): Promise<{ recovering?: string[] }>;
}

export function recoveryAdapterOf(client: WalletAdapter): ChannelRecoveryAdapter | null {
  const candidate = client as unknown as Partial<ChannelRecoveryAdapter>;
  return typeof candidate.getDetailedRecoveryStatus === 'function'
    ? (candidate as ChannelRecoveryAdapter)
    : null;
}

export function recoveryNeedsAttention(status: DetailedRecoveryStatus | null): boolean {
  if (!status) return false;
  return (
    status.importPending ||
    status.state === 'restore-required' ||
    status.state === 'restoring' ||
    status.state === 'restart-required' ||
    status.state === 'fenced' ||
    status.heldChannels.length > 0 ||
    (status.mode === 'peer-storage' && (status.capsules.best?.guardians.length ?? 0) === 3)
  );
}
