import { WalletClient, WalletError } from '@beignet/wallet-core';
import type { ActivityStore, WalletRecord, CreatedWallet, CreateWalletInput, ElectrumServer, HostConfig, Network } from '@beignet/wallet-core';

import type { PaymentNote, PaymentNoteStore } from '../chicory/src/services/paymentNotes.ts';
import type {
  ChannelRecoveryAdapter,
  DetailedRecoveryStatus,
  ForceCloseQuote,
  GuardianCandidate,
  RecoveryChannelDetail,
  RecoveryMode,
  RecoveryRestoreResult,
  ResolvedGuardian,
  SelfCloseQuote,
} from '../chicory/src/services/recovery.ts';

/** The wallet whose recovery phrase a new wallet on another network reuses. */
export interface SeedReference { walletId: string; network: Network; nodeId?: string }
/** One client's create request, for the transport to send its seed or recovery options. */
interface PendingCreate {
  seedFrom?: SeedReference;
  recoveryAutoApply?: boolean;
  recoveryMode?: RecoveryMode;
  recoveryGuardians?: string[];
}

// These satisfy wallet-core's remote-host connection shape. Neither value is a
// credential or a network destination: the injected transport consumes both.
const TRANSPORT_ORIGIN = 'http://127.0.0.1';
const TRANSPORT_MARKER = 'desktop-session-cookie';

/** The size of the transaction that claims a force closed channel's own output. */
const CLAIM_VBYTES = 121;

export interface HostWalletClientOptions {
  walletId?: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  store?: ActivityStore;
}

/** Keep wallet-core's request handling over the authenticated local session. */
export function createSameOriginWalletFetch(
  request: typeof globalThis.fetch = globalThis.fetch,
  pending: PendingCreate = {},
): typeof globalThis.fetch {
  return async (input, init = {}) => {
    // WalletClient always supplies its synthetic origin plus an API path.
    // Reject other callers rather than forwarding cookies to an arbitrary URL.
    const url = new URL(String(input));
    if (
      url.origin !== TRANSPORT_ORIGIN ||
      url.username ||
      url.password ||
      url.hash ||
      !/^\/(?:api|wallets)\//.test(url.pathname)
    ) {
      throw new WalletError('Choose a valid wallet API path.', 'INVALID_URL');
    }

    let path = url.pathname + url.search;
    let method = init.method ?? 'GET';
    let body = init.body;

    // The manager deliberately reveals phrases through POST rather than the
    // daemon GET route, so links and prefetches cannot retrieve them.
    const phrase = /^\/wallets\/([a-zA-Z0-9_-]{1,128})\/api\/mnemonic$/.exec(path);
    if (method === 'GET' && phrase) {
      path = `/api/wallets/${phrase[1]}/recovery-phrase`;
      method = 'POST';
      body = '{}';
    }

    // The manager's create route generates a seed even when given a mnemonic.
    // A restore must go through its separate import route, exactly once.
    if (method === 'POST' && path === '/api/wallets' && typeof body === 'string') {
      const inputBody = JSON.parse(body);
      const nextBody: Record<string, unknown> = { ...inputBody };
      let mutated = false;
      if (Object.prototype.hasOwnProperty.call(inputBody, 'mnemonic')) {
        path = '/api/wallets/import';
      } else if (pending.seedFrom) {
        // The service reads the named wallet's phrase itself. Only the
        // reference travels, never the phrase.
        nextBody.seedFrom = pending.seedFrom;
        mutated = true;
      }
      if (
        pending.recoveryAutoApply !== undefined ||
        pending.recoveryMode !== undefined ||
        pending.recoveryGuardians !== undefined
      ) {
        const nextMode = pending.recoveryMode ?? inputBody.recoveryMode;
        if (nextMode !== undefined) nextBody.recoveryMode = nextMode;
        if (pending.recoveryGuardians !== undefined) nextBody.recoveryGuardians = pending.recoveryGuardians;
        if (pending.recoveryAutoApply === true && nextMode === 'peer-storage') {
          nextBody.recoveryAutoApply = true;
        }
        mutated = true;
      }
      if (mutated) body = JSON.stringify(nextBody);
    }

    const response = await request(path, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body } : {}),
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      ...(init.signal ? { signal: init.signal } : {}),
    });
    if (method !== 'GET' || !/^\/wallets\/[^/]+\/api\/payments$/.test(path) || !response.ok)
      return response;
    const packet = await response.clone().json();
    if (packet?.ok === false || !Array.isArray(packet?.result)) return response;
    const rows = packet.result.map((payment: Record<string, unknown>) => {
      if (payment.direction !== 'OUTGOING' || payment.status !== 'COMPLETED' || payment.payAll ||
          payment.amountSemantics !== 'total-debit-including-fee') return payment;
      if (payment.feeSats == null) return payment;
      if (!Number.isSafeInteger(payment.amountSats) || !Number.isSafeInteger(payment.feeSats) ||
          (payment.feeSats as number) < 0 || (payment.feeSats as number) > (payment.amountSats as number))
        throw new WalletError('The wallet could not verify this payment amount and fee.', 'INVALID_RESPONSE');
      return { ...payment, debitSats: payment.amountSats,
        amountSats: (payment.amountSats as number) - (payment.feeSats as number),
        amountSemantics: 'recipient-amount' };
    });
    const headers = new Headers(response.headers);
    headers.delete('Content-Length'); headers.delete('Content-Encoding');
    return new Response(JSON.stringify({ ...packet, result: rows }), {
      status: response.status, statusText: response.statusText, headers,
    });
  };
}

/** How a wallet's start stands, as the local service sees it (`startState`). */
export interface StartState {
  /** The engine answers. */
  running: boolean;
  /** A primary node is connected: the one primary, or any of the ranked ones. */
  primaryConnected: boolean;
  /** The start failed, in these words. */
  failed?: string;
}

/** What the local service records of a wallet, as `startState` reads it. */
interface StartRecord {
  status?: string;
  healthy?: boolean;
  lastStartError?: { message?: string } | null;
  lfbw?: { primaryPubkey?: string; primaries?: Array<{ pubkey?: string | null }> };
}

/** What the engine says of a peer. */
interface Peer { pubkey?: string; state?: string; connected?: boolean }

export class UmbrelWalletClient extends WalletClient implements ChannelRecoveryAdapter {
  // wallet-core's pinned runtime provides this transport method. Declaring its
  // existing signature lets host settings and stop actions use its response and
  // uncertain-result handling too, without duplicating payment transport code.
  declare protected _request: (
    path: string,
    method?: string,
    body?: unknown,
    readOnly?: boolean,
  ) => Promise<unknown>;
  declare protected _get: (path: string) => Promise<unknown>;
  declare protected _record: () => Promise<unknown>;

  private readonly pendingCreate: PendingCreate;

  constructor(options: HostWalletClientOptions = {}) {
    const pending: PendingCreate = {};
    super(
      {
        url: TRANSPORT_ORIGIN,
        token: TRANSPORT_MARKER,
        ...(options.walletId ? { walletId: options.walletId } : {}),
      },
      {
        fetch: createSameOriginWalletFetch(options.fetch, pending),
        now: options.now,
        store: options.store,
      },
    );
    this.pendingCreate = pending;
  }

  /**
   * With `seedFrom`, the new wallet reuses that wallet's recovery phrase
   * inside the local service, for a wallet on another network. The reference
   * applies to this one request only.
   */
  override async createWallet(
    input?: CreateWalletInput & {
      seedFrom?: SeedReference;
      recoveryAutoApply?: boolean;
      recoveryMode?: RecoveryMode;
      recoveryGuardians?: string[];
    },
  ): Promise<CreatedWallet> {
    const { seedFrom, recoveryAutoApply, recoveryMode, recoveryGuardians, ...rest } = input ?? {};
    const hasPending =
      seedFrom !== undefined ||
      recoveryAutoApply !== undefined ||
      recoveryMode !== undefined ||
      recoveryGuardians !== undefined;
    if (!hasPending) return super.createWallet(rest);
    if (seedFrom && rest.mnemonic !== undefined)
      throw new WalletError('A restored phrase and a reused phrase cannot be combined.', 'INVALID_PARAMS');
    if (this.pendingCreate.seedFrom) throw new WalletError('Wait for the current wallet to be created.', 'ACTION_IN_PROGRESS');
    if (seedFrom) {
      this.pendingCreate.seedFrom = {
        walletId: seedFrom.walletId,
        network: seedFrom.network,
        ...(seedFrom.nodeId ? { nodeId: seedFrom.nodeId } : {}),
      };
    }
    this.pendingCreate.recoveryAutoApply = recoveryAutoApply;
    this.pendingCreate.recoveryMode = recoveryMode;
    this.pendingCreate.recoveryGuardians = recoveryGuardians;
    try {
      return await super.createWallet(rest);
    } finally {
      this.pendingCreate.seedFrom = undefined;
      this.pendingCreate.recoveryAutoApply = undefined;
      this.pendingCreate.recoveryMode = undefined;
      this.pendingCreate.recoveryGuardians = undefined;
    }
  }

  /**
   * How the wallet's start stands, for a page to follow it closely: from the
   * local service's record, with one read of the engine's peers once it
   * answers. Much lighter than a snapshot, so it can be asked often.
   */
  async startState(): Promise<StartState> {
    const record = await this._record() as StartRecord;
    if (record.status === 'error')
      return { running: false, primaryConnected: false, failed: record.lastStartError?.message || 'The wallet could not start.' };
    if (!record.healthy) {
      const id = this.connection.walletId;
      const recMode = (record as { recovery?: { mode?: string } }).recovery?.mode;
      if (id && (recMode === 'quorum' || recMode === 'async-remote')) {
        const status = (await this._request(
          `/wallets/${encodeURIComponent(id)}/api/recovery/status`,
          'GET',
          undefined,
          true,
        ).catch(() => null)) as { state?: string } | null;
        if (status?.state === 'restore-required') {
          return {
            running: false,
            primaryConnected: false,
            failed: 'Your Quorum Guardians hold channel state for this wallet. Open Channel recovery to restore live channels.',
          };
        }
      }
      return { running: false, primaryConnected: false };
    }
    // Every ranked primary counts (coreyphillips/beignet#1924); a record
    // from an engine with one primary names that one alone.
    const keys = (record.lfbw?.primaries ?? [])
      .map(entry => entry?.pubkey)
      .filter((key): key is string => typeof key === 'string' && key.length > 0);
    if (!keys.length && record.lfbw?.primaryPubkey) keys.push(record.lfbw.primaryPubkey);
    const peers = keys.length ? await this._get('/peers').catch(() => null) : null;
    return {
      running: true,
      primaryConnected: Array.isArray(peers) && peers.some((peer: Peer) => typeof peer.pubkey === 'string' &&
        keys.includes(peer.pubkey) && (peer.state === 'connected' || peer.state === 'ready' || peer.connected === true)),
    };
  }

  openPaymentNotes(wallet: Pick<WalletRecord, 'id' | 'network'>): PaymentNoteStore {
    const connection = this.connection;
    const path = `/api/wallets/${encodeURIComponent(wallet.id)}/payment-notes/${encodeURIComponent(wallet.network)}`;
    const checkSelection = () => {
      if (wallet.id !== connection.walletId || this.connection !== connection)
        throw new WalletError('Reopen the selected wallet to edit its notes.', 'WALLET_CHANGED');
    };
    const request = async (method: string, body?: unknown) => {
      checkSelection();
      const entries = await this._request(path, method, body);
      checkSelection();
      if (!Array.isArray(entries) || !entries.every(row => Array.isArray(row) && row.length === 2 &&
        typeof row[0] === 'string' && typeof row[1]?.text === 'string' &&
        (row[1].address === undefined || typeof row[1].address === 'string')))
        throw new WalletError('The local wallet returned unreadable private notes.', 'INVALID_RESPONSE');
      return new Map<string, PaymentNote>(entries as [string, PaymentNote][]);
    };
    return {
      read: () => request('GET'),
      save: (key, note) => request('PUT', { key, note }),
      move: moves => request('POST', { moves: [...moves] }),
    };
  }

  async stopWallet(): Promise<void> {
    const id = this.connection.walletId;
    if (!id) throw new WalletError('Choose a wallet first.', 'NO_WALLET');
    await this._request(`/api/wallets/${encodeURIComponent(id)}/stop`, 'POST', {});
  }

  async updateWalletSettings({
    electrum,
  }: { electrum: ElectrumServer }): Promise<void> {
    const id = this.connection.walletId;
    if (!id) throw new WalletError('Choose a wallet first.', 'NO_WALLET');
    // A manager settings update can restart the daemon. Invalidate reviews and
    // reads already in flight before beginning it, including an uncertain PATCH.
    this.selectWallet(id);
    const connection = this.connection;
    await this._request(`/api/wallets/${encodeURIComponent(id)}`, 'PATCH', { electrum });
    if (this.connection !== connection) {
      throw new WalletError(
        'The selected wallet changed. Refresh before continuing.',
        'WALLET_CHANGED',
      );
    }
  }

  private requireWalletId(): string {
    const id = this.connection.walletId;
    if (!id) throw new WalletError('Choose a wallet first.', 'NO_WALLET');
    return id;
  }

  async getDetailedRecoveryStatus(): Promise<DetailedRecoveryStatus> {
    const id = this.requireWalletId();
    const [raw, record, cfg, liveChannels] = await Promise.all([
      this._request(`/wallets/${encodeURIComponent(id)}/api/recovery/status`, 'GET', undefined, true) as Promise<Record<string, any>>,
      this._request(`/api/wallets/${encodeURIComponent(id)}`, 'GET', undefined, true).catch(() => null) as Promise<Record<string, any> | null>,
      this._request('/api/config', 'GET', undefined, true).catch(() => null) as Promise<(HostConfig & { guardianHostingAvailable?: boolean; guardianRotationAvailable?: boolean }) | null>,
      this._request(`/wallets/${encodeURIComponent(id)}/api/channels`, 'GET', undefined, true).catch(() => []) as Promise<Array<Record<string, any>>>,
    ]);
    const liveById = new Map<string, Record<string, any>>();
    if (Array.isArray(liveChannels)) {
      for (const ch of liveChannels) {
        if (typeof ch?.channelId === 'string') {
          liveById.set(ch.channelId, ch);
        }
      }
    }
    const rawChannels = Array.isArray(raw?.node?.channels) ? raw.node.channels : [];
    const seen = new Set<string>();
    const channels: RecoveryChannelDetail[] = [];
    for (const ch of rawChannels) {
      if (typeof ch?.channelId !== 'string') continue;
      seen.add(ch.channelId);
      const extra = liveById.get(ch.channelId);
      channels.push({
        channelId: ch.channelId,
        status: String(ch.status || extra?.state || 'unknown'),
        localBalanceSats: typeof extra?.localBalanceSats === 'number' ? extra.localBalanceSats : undefined,
        capacitySats: typeof extra?.capacitySats === 'number' ? extra.capacitySats : undefined,
        restoreRecencyUnproven: ch.restoreRecencyUnproven === true || extra?.restoreRecencyUnproven === true,
        reestablishRecencyUnproven: ch.reestablishRecencyUnproven === true || extra?.reestablishRecencyUnproven === true,
        reestablishSecretMissing: ch.reestablishSecretMissing === true || extra?.reestablishSecretMissing === true,
        restoreRevokedRisk: ch.restoreRevokedRisk === true || extra?.restoreRevokedRisk === true,
        fundingUnidentified: ch.fundingUnidentified === true || extra?.fundingUnidentified === true,
      });
    }
    for (const [channelId, extra] of liveById.entries()) {
      if (seen.has(channelId)) continue;
      channels.push({
        channelId,
        status: String(extra?.state || extra?.status || 'unknown'),
        localBalanceSats: typeof extra?.localBalanceSats === 'number' ? extra.localBalanceSats : undefined,
        capacitySats: typeof extra?.capacitySats === 'number' ? extra.capacitySats : undefined,
        restoreRecencyUnproven: extra?.restoreRecencyUnproven === true,
        reestablishRecencyUnproven: extra?.reestablishRecencyUnproven === true,
        reestablishSecretMissing: extra?.reestablishSecretMissing === true,
        restoreRevokedRisk: extra?.restoreRevokedRisk === true,
        fundingUnidentified: extra?.fundingUnidentified === true,
      });
    }
    const best = raw?.capsules?.best ?? null;
    const guardians = Array.isArray(record?.recovery?.guardians)
      ? record.recovery.guardians.filter((g: unknown): g is string => typeof g === 'string')
      : [];
    const autoApplyPhase = (raw?.autoApply?.phase || 'idle') as DetailedRecoveryStatus['autoApply']['phase'];
    const autoApplyEnabled = raw?.autoApply?.enabled === true;
    const importPending =
      raw?.importPending === true ||
      (autoApplyEnabled &&
        (autoApplyPhase === 'idle' || autoApplyPhase === 'settling' || autoApplyPhase === 'applying'));
    return {
      walletId: id,
      mode: (raw?.mode || record?.recovery?.mode || 'peer-storage') as RecoveryMode,
      state: (raw?.state || 'running') as DetailedRecoveryStatus['state'],
      importPending,
      importComplete: raw?.importComplete === true || autoApplyPhase === 'applied',
      autoApply: {
        enabled: autoApplyEnabled,
        phase: autoApplyPhase,
        lastReason: typeof raw?.autoApply?.lastReason === 'string' ? raw.autoApply.lastReason : null,
      },
      capsules: {
        candidates: Number(raw?.capsules?.candidates || 0),
        best: best
          ? {
              fromPeer: String(best.fromPeer || ''),
              channelCount: Number(best.channelCount || 0),
              writerEpoch: String(best.writerEpoch || '0'),
              latestSequence: String(best.latestSequence || '0'),
              guardians: Array.isArray(best.guardians) ? best.guardians : [],
            }
          : null,
      },
      guardians,
      guardianServe: record?.guardianServe === true,
      guardianHostingAvailable: cfg?.guardianHostingAvailable === true,
      guardianRotationAvailable: cfg?.guardianRotationAvailable === true,
      channels,
      heldChannels: channels.filter(
        (ch) =>
          (ch.restoreRecencyUnproven || ch.reestablishRecencyUnproven) &&
          !ch.restoreRevokedRisk,
      ),
      revokedChannels: channels.filter((ch) => ch.restoreRevokedRisk),
    };
  }

  async adoptCapsuleGuardians(mode: 'quorum' | 'async-remote' = 'quorum'): Promise<void> {
    const id = this.requireWalletId();
    this.selectWallet(id);
    await this._request(`/api/wallets/${encodeURIComponent(id)}/recovery/adopt-capsule-guardians`, 'POST', { mode });
  }

  async adoptAndRestoreCapsuleGuardians(mode: 'quorum' | 'async-remote' = 'quorum'): Promise<RecoveryRestoreResult> {
    const id = this.requireWalletId();
    this.selectWallet(id);
    await this._request(`/api/wallets/${encodeURIComponent(id)}/recovery/adopt-capsule-guardians`, 'POST', { mode });
    return (await this._request(`/wallets/${encodeURIComponent(id)}/api/recovery/restore`, 'POST', {
      confirm: true,
    })) as RecoveryRestoreResult;
  }

  async restoreFromGuardians(): Promise<RecoveryRestoreResult> {
    const id = this.requireWalletId();
    return (await this._request(`/wallets/${encodeURIComponent(id)}/api/recovery/restore`, 'POST', {
      confirm: true,
    })) as RecoveryRestoreResult;
  }

  async restoreFromCapsule(unfenced = false): Promise<RecoveryRestoreResult> {
    const id = this.requireWalletId();
    return (await this._request(`/wallets/${encodeURIComponent(id)}/api/recovery/restore-capsule`, 'POST', {
      confirm: true,
      ...(unfenced ? { unfenced: true } : {}),
    })) as RecoveryRestoreResult;
  }

  async cancelPendingPeerRestore(): Promise<void> {
    const id = this.requireWalletId();
    this.selectWallet(id);
    await this._request(`/api/wallets/${encodeURIComponent(id)}`, 'PATCH', {
      recoveryMode: 'peer-storage',
      recoveryAutoApply: false,
    });
  }

  async updateRecoverySettings(input: {
    recoveryMode?: RecoveryMode;
    recoveryGuardians?: string[];
    recoveryAutoApply?: boolean;
    guardianServe?: boolean;
  }): Promise<void> {
    const id = this.requireWalletId();
    this.selectWallet(id);
    await this._request(`/api/wallets/${encodeURIComponent(id)}`, 'PATCH', input);
  }

  async rotateGuardians(guardians: string[]): Promise<{ generation?: string; retired?: number }> {
    const id = this.requireWalletId();
    return (await this._request(`/api/wallets/${encodeURIComponent(id)}/recovery/rotate`, 'POST', {
      guardians,
    })) as { generation?: string; retired?: number };
  }

  async resolveGuardian(uri: string): Promise<ResolvedGuardian> {
    return (await this._request('/api/recovery/resolve-guardian', 'POST', { uri })) as ResolvedGuardian;
  }

  async getGuardianCandidates(): Promise<GuardianCandidate[]> {
    const list = await this._request('/api/guardians/candidates', 'GET', undefined, true);
    return Array.isArray(list) ? (list as GuardianCandidate[]) : [];
  }

  async quoteSelfClose(channelId: string): Promise<SelfCloseQuote> {
    const id = this.requireWalletId();
    const quote = (await this._request(`/wallets/${encodeURIComponent(id)}/api/channel/close-quote`, 'POST', {
      channelId,
      acceptStaleStateRisk: true,
    })) as Record<string, any>;
    const feeSats = Number(quote?.feeSats ?? quote?.networkFeeSats ?? quote?.estimatedFeeSats ?? 0);
    const payoutSats = Number(quote?.amountSats ?? quote?.payoutSats ?? quote?.outputSats ?? 0);
    const localSats = Number(quote?.localBalanceSats ?? quote?.localSats ?? payoutSats + feeSats);
    return { channelId, localSats, feeSats, payoutSats };
  }

  async executeSelfClose(channelId: string, address?: string): Promise<{ txid?: string }> {
    const id = this.requireWalletId();
    const res = (await this._request(`/wallets/${encodeURIComponent(id)}/api/channel/close`, 'POST', {
      channelId,
      ...(address ? { address } : {}),
      acceptStaleStateRisk: true,
    })) as Record<string, any>;
    if (res && res.ok === false) {
      throw new WalletError(
        res.error?.message || res.message || 'Could not close the held channel.',
        res.error?.code || 'CLOSE_FAILED',
      );
    }
    return { txid: typeof res?.txid === 'string' ? res.txid : undefined };
  }

  /**
   * The engine quotes no price for a force close, so this estimates it: the
   * claim of the wallet's own output at the rate of the network and, for the one
   * who opened the channel, its closing transaction with the two small outputs
   * that an anchor channel adds to it. No figure where the engine does not say
   * who opened it or at what rate.
   */
  async quoteForceClose(channelId: string): Promise<ForceCloseQuote> {
    const api = `/wallets/${encodeURIComponent(this.requireWalletId())}/api`;
    const [rows, rates] = (await Promise.all([
      this._request(`${api}/channels`, 'GET', undefined, true),
      this._request(`${api}/fees/estimates`, 'GET', undefined, true),
    ])) as [Record<string, any>[], Record<string, any>];
    const row = Array.isArray(rows) ? rows.find(channel => channel?.channelId === channelId) : undefined;
    const claim = Math.ceil(Number(rates?.normal) * CLAIM_VBYTES);
    const closing =
      row?.isOpener === false
        ? 0
        : row?.isOpener === true
          ? Math.floor((Number(row.feeratePerKw) * (row.isAnchor ? 1_124 : 724)) / 1_000) + (row.isAnchor ? 660 : 0)
          : NaN;
    const feeSats = claim + closing;
    const delay = row?.toSelfDelay;
    return {
      channelId,
      feeSats: claim > 0 && Number.isSafeInteger(feeSats) ? feeSats : null,
      delayBlocks: Number.isSafeInteger(delay) && delay > 0 ? delay : null,
    };
  }

  /**
   * Starts the way out of a hold. It never waives a risk: the engine closes on
   * the earlier funding only while that is provably safe, and refuses otherwise.
   */
  async executeForceClose(channelId: string): Promise<{ txid?: string }> {
    const api = `/wallets/${encodeURIComponent(this.requireWalletId())}/api`;
    const row = async () => {
      const rows = (await this._request(`${api}/channels`, 'GET', undefined, true)) as Record<string, any>[];
      return Array.isArray(rows) ? rows.find(channel => channel?.channelId === channelId) : undefined;
    };
    // The page can be some seconds old, and a close is for good.
    const held = await row().catch((cause: Error) => {
      throw new WalletError(cause.message, 'FORCE_CLOSE_FAILED');
    });
    if (!held?.fundingConflict) throw new WalletError('This channel is not on hold any more.', 'FORCE_CLOSE_FAILED');
    const res = (await this._request(`${api}/channel/forceclose`, 'POST', { channelId }).catch(async cause => {
      // The answer can be lost once the close has started, and the channel then says so.
      if ((await row().catch(() => undefined))?.state === 'FORCE_CLOSED') return { forceClosed: true };
      throw cause;
    })) as Record<string, any>;
    if (res?.forceClosed !== true) {
      throw new WalletError('The wallet did not close this channel.', 'FORCE_CLOSE_FAILED');
    }
    return { txid: typeof res.commitmentTxid === 'string' ? res.commitmentTxid : undefined };
  }

  async getStaticChannelBackup(): Promise<{ encoded: string }> {
    const id = this.requireWalletId();
    return (await this._request(`/wallets/${encodeURIComponent(id)}/api/backup/scb`, 'GET', undefined, true)) as {
      encoded: string;
    };
  }

  async restoreStaticChannelBackup(encoded: string): Promise<{ recovering?: string[] }> {
    const id = this.requireWalletId();
    return (await this._request(`/wallets/${encodeURIComponent(id)}/api/restore/scb`, 'POST', {
      confirm: true,
      encoded,
    })) as { recovering?: string[] };
  }
}

export function createHostWalletClient(
  options: HostWalletClientOptions = {},
): UmbrelWalletClient {
  return new UmbrelWalletClient(options);
}
