'use strict';

// Shared by the CLI hosts and the portable engine. Keep this module independent
// of Node APIs, including filesystem storage. Beignet owns the signed payload,
// channel watch and backup. This journal only records which opens opted in.
const { Buffer } = require('buffer');
const KEY = 'chicory.earlyFunding.v1';
const hex = bytes => typeof bytes === 'string' ? bytes : bytes?.toString('hex');
const reverse = id => Buffer.from(id, 'hex').reverse().toString('hex');
const key = p => p.txid + ':' + p.vout;
const inputs = tx => tx.ins.map(i => ({ txid: reverse(i.hash), vout: i.index }));
const validHash = id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);

function installEarlyFundingRecovery(host, bitcoin = require('bitcoinjs-lib')) {
  const { node, wallet } = host;
  const { storage, channelManager: manager, fundingProvider: provider } = node;
  const scriptHash = script => reverse(bitcoin.crypto.sha256(script));
  const decode = raw => bitcoin.Transaction.fromHex(raw);
  const saved = storage?.loadMetadata(KEY);
  let jobs = saved ? JSON.parse(saved) : [];
  if (!Array.isArray(jobs) || jobs.some(j => !Array.isArray(j.coins) ||
    (j.dormant && (!validHash(j.txid) || !validHash(j.channelId))))) {
    throw new Error('Invalid early funding recovery data');
  }
  let closed = false;
  let timer;
  let checking;
  let opening = false;
  let starting;
  const absence = new Map();
  const nextPoll = new Map();

  function commit(next) {
    if (closed) throw new Error('Early funding recovery is closed');
    const json = JSON.stringify(next);
    storage.saveMetadata(KEY, json);
    if (storage.loadMetadata(KEY) !== json) throw new Error('Could not persist early funding recovery');
    jobs = next;
    schedule();
  }

  function update(job, next) {
    if (!jobs.includes(job)) throw new Error('Early funding record changed');
    commit(next ? jobs.map(j => j === job ? next : j) : jobs.filter(j => j !== job));
    return next;
  }

  function schedule() {
    if (jobs.length && !timer && !closed) {
      timer = setInterval(() => { void check(true).catch(() => {}); }, 10000);
      timer.unref?.();
    } else if (!jobs.length && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  const isDormant = id => jobs.some(j => j.dormant && j.channelId === hex(id));
  const paused = txid => jobs.some(j => j.dormant && j.txid === txid);
  const pausedHex = raw => {
    if (!jobs.some(j => j.dormant)) return false;
    try { return paused(decode(raw).getId()); } catch { return false; }
  };

  // Before startup restores its pending index, fence every retry route. In
  // particular the missing-funding handler bypasses the normal broadcaster.
  // A subsequent void must never unfreeze a coin now pledged to a new child.
  const hooks = {
    broadcastPendingFundingTx: id => paused(reverse(id)),
    disposeMissingFunding: (id, txid) => isDormant(id) && paused(txid),
    renewTransactionPledges: pausedHex,
    releaseFundingTxPledges: pausedHex
  };
  for (const [name, skip] of Object.entries(hooks)) {
    const original = node[name];
    if (typeof original !== 'function') throw new Error('Unsupported funding engine method ' + name);
    node[name] = function (...args) {
      if (!skip(...args)) return original.apply(this, args);
    };
  }

  // An ordinary max open can start with confirmed coins and gain a pending
  // deposit while waiting for its peer. Keep its original selection tied to
  // the channel object only until acceptance. Abandoned opens can be collected.
  const confirmed = new WeakMap();
  let startingConfirmed;
  const openChannel = node.openChannel;
  if (openChannel) node.openChannel = function (...args) {
    const max = args[4];
    if (!max || starting) return openChannel.apply(this, args);
    const coins = snapshot();
    if (coins.some(c => c.pending)) return openChannel.apply(this, args);
    startingConfirmed = coins.map(key).sort();
    try {
      const channel = openChannel.apply(this, args);
      if (channel) confirmed.set(channel, startingConfirmed);
      return channel;
    } finally {
      startingConfirmed = undefined;
    }
  };

  // A synchronous v2 quote can run before openChannel returns the temporary
  // ID. After that call only this opening's ID may use its original snapshot.
  if (provider) provider.openingInputs = (tempId, zeroConf) => {
    if (closed) return [];
    // A trusted max open cannot sweep an unconfirmed deposit that arrived
    // after its quote. The provider also compares the full spendable set.
    if (zeroConf) return snapshot().filter(c => !c.pending).map(key).sort();
    const temp = hex(tempId);
    const job = starting || (temp && jobs.find(j => !j.txid && j.temp === temp));
    if (job) return job.coins.map(key).sort();
    if (startingConfirmed) return startingConfirmed;
    const channel = manager.listChannels().find(c => confirmed.has(c) &&
      hex(c.getFullState().temporaryChannelId) === temp);
    if (!channel) return;
    const expected = confirmed.get(channel);
    confirmed.delete(channel);
    return expected;
  };

  function snapshot() {
    return wallet.listUtxos()
      .filter(u => !wallet.isUtxoFrozen(u.tx_hash, u.tx_pos))
      .map(u => ({
        txid: u.tx_hash, vout: u.tx_pos, value: u.value,
        scriptHash: u.scriptHash, pending: u.height <= 0
      }));
  }

  function open(pubkey, start) {
    if (closed || opening || jobs.some(j => !j.dormant || !j.released)) {
      throw new Error('Early funding is unavailable or already in progress');
    }
    const coins = snapshot();
    if (!coins.some(c => c.pending)) return start();
    if (!storage || !node._chainBackend?.listUnspent || !provider?.runSelection ||
        !provider.pledge || !provider.adoptStalePledges || !provider.releasePledge ||
        coins.some(c => !validHash(c.txid) || !validHash(c.scriptHash))) {
      throw new Error('Early funding recovery is unavailable');
    }
    // Record intent before the synchronous open can send any peer message.
    // Excluding existing channels makes a crash before saving the temporary
    // ID recoverable without attaching to an older opening with the same peer.
    const job = {
      peer: pubkey.toLowerCase(), coins,
      existing: manager.listChannels().map(c => hex(c.getFullState().temporaryChannelId))
    };
    commit([...jobs, job]);
    opening = true;
    const success = result => {
      const temp = hex(result.getFullState?.().temporaryChannelId ?? result.channelId);
      if (validHash(temp)) update(job, { peer: job.peer, coins, temp });
      return result;
    };
    const finish = () => { opening = false; void check().catch(() => {}); };
    let async = false;
    try {
      starting = job;
      const result = start();
      starting = undefined;
      if (typeof result?.then !== 'function') return success(result);
      async = true;
      return result.then(success).finally(finish);
    } finally {
      starting = undefined;
      if (!async) finish();
    }
  }

  function matches(job) {
    return manager.listChannels().filter(channel => {
      const s = channel.getFullState();
      if (s.role !== 'OPENER') return false;
      if (job.channelId) return hex(s.channelId) === job.channelId;
      if (job.temp) return hex(s.temporaryChannelId) === job.temp || hex(s.channelId) === job.temp;
      return !job.existing.includes(hex(s.temporaryChannelId)) &&
        manager.getPeerForChannel(s.channelId || s.temporaryChannelId) === job.peer;
    });
  }

  function eligible(channel) {
    const s = channel.getFullState();
    // v1 signs the Bitcoin transaction before the peer sends funding_signed.
    // A disconnect then discards that opening. Keep only the temporary intent
    // until the peer commitment and, for v2, the funding witnesses are secured.
    return s.role === 'OPENER' && s.minimumDepth > 0 && !s.localChannelReady &&
      s.state !== 'SENT_FUNDING_CREATED' && !!s.remoteCommitmentSignature &&
      (s.fundingVersion !== 2 || !s.v2InFlight || s.v2InFlight.fullySigned === true) &&
      !channel.isFundingKnownOnChain() && !s.zeroConfEnabled &&
      !s.leaseExpiry && !s.leaseFeeSats && !s.spliceInFlight && !s.preSpliceSpendWatches?.length &&
      !s.v2PreviousAttempts?.length && !s.auxiliaryState;
  }

  // Only an explicit backend miss counts. Electrum transport errors can carry
  // the same message under ChainBackendUnavailableError.
  async function lookup(id) {
    let raw;
    try {
      raw = await node._chainBackend.getTransaction(id);
    } catch (err) {
      if (err.name === 'Error' && err.message === 'No hex data for transaction ' + id) return null;
      throw err;
    }
    const tx = bitcoin.Transaction.fromBuffer(raw);
    if (tx.getId() !== id) throw new Error('Unexpected funding transaction returned');
    return tx;
  }

  // Remember authenticated parent inputs while the deposit is still visible.
  // A wallet transaction paying the same address is not proof of replacement.
  async function rememberParents(job) {
    const coins = [...job.coins];
    let changed = false;
    for (const [i, coin] of coins.entries()) {
      if (!coin.pending || coin.parents) continue;
      const tx = await lookup(coin.txid);
      if (!tx) continue;
      const output = tx.outs[coin.vout];
      if (!output || Number(output.value) !== coin.value || scriptHash(output.script) !== coin.scriptHash) {
        throw new Error('Unexpected deposit output');
      }
      coins[i] = { ...coin, parents: inputs(tx) };
      changed = true;
    }
    return changed ? update(job, { ...job, coins }) : job;
  }

  function otherPledges(job) {
    const reserved = new Set();
    function add(raw) {
      if (!raw) return;
      const tx = decode(raw);
      if (tx.getId() === job.txid || paused(tx.getId())) return;
      for (const input of inputs(tx)) reserved.add(key(input));
    }
    for (const entry of node.pendingFundingTxs.values()) add(entry.txHex);
    for (const channel of manager.listChannels()) {
      const s = channel.getFullState();
      add(s.pendingFundingTxHex);
      add(s.v2InFlight?.fundingTxHex);
      for (const attempt of s.v2PreviousAttempts ?? []) add(attempt.fundingTxHex);
      add(s.spliceInFlight?.spliceTxHex);
      for (const splice of s.unconfirmedSpliceTxs ?? []) add(splice.txHex);
    }
    return reserved;
  }

  const freezes = () => new Map(wallet.listFrozenUtxos()
    .filter(u => u.freezeTag === 'funding-pledge')
    .map(u => [u.tx_hash + ':' + u.tx_pos, u.frozenAt]));

  // Keep the ownership check and the release in the same selection queue.
  // Another v2 opening or a splice may have a reservation before it has any
  // transaction to find in otherPledges. The frozenAt value identifies the
  // original reservation across restarts. Never adopt one while retiring it.
  async function release(job, valid) {
    if (job.released) return job;
    const released = await provider.runSelection(async () => {
      if (!valid()) return job;
      provider.adoptStalePledges();
      const reserved = otherPledges(job);
      const current = freezes();
      const ours = job.coins.filter(c => !reserved.has(key(c)) &&
        Number.isSafeInteger(c.freeze) && current.get(key(c)) === c.freeze);
      if (provider.releaseInputPledgesLocked) {
        await provider.releaseInputPledgesLocked(ours);
      } else {
        // Stock 0.41 has this operation inline in releaseInputPledges.
        // Calling that public operation here would lock the provider twice.
        for (const coin of ours) {
          const k = key(coin);
          if (!provider.pledged.has(k)) continue;
          if (await provider.releasePledge(coin.txid, coin.vout)) provider.pledged.delete(k);
          else provider.pledged.set(k, 0);
          provider.renewedPledges.delete(k);
        }
      }
      const remaining = freezes();
      if (!valid() || ours.some(c => remaining.get(key(c)) === c.freeze)) return job;
      return update(job, { ...job, released: true });
    });
    if (released !== job) host.emit?.('channel:funding-released', { channelId: job.channelId });
    return released;
  }

  async function recover(job, valid) {
    return provider.runSelection(async () => {
      if (!valid()) return job;
      const reserved = otherPledges(job);
      const live = new Set(wallet.listUtxos().map(c => c.tx_hash + ':' + c.tx_pos));
      const coins = [];
      for (const coin of job.coins) {
        const k = key(coin);
        // An old child coming back does not transfer a new negotiation's
        // pledge to it. Only record a fresh freeze this recovery created.
        let freeze;
        if (live.has(k) && !reserved.has(k) && !wallet.isUtxoFrozen(coin.txid, coin.vout)) {
          const refusal = await provider.pledge(coin.txid, coin.vout, true);
          if (refusal) throw new Error('Could not reserve recovered funding input');
          freeze = freezes().get(k);
        }
        coins.push({ ...coin, freeze });
      }
      if (!valid()) return job;
      return update(job, { ...job, coins, dormant: false, released: false });
    });
  }

  async function conflict(job) {
    // The backend reports a position but does not authenticate a merkle path.
    // A deep competing spend can slow polling, never delete the signed channel.
    for (const coin of job.coins) {
      const candidates = [{ ...coin, expected: job.txid },
        ...(coin.parents ?? []).map(p => ({ ...p, expected: coin.txid }))];
      for (const p of candidates) {
        let hash = p.scriptHash;
        if (!hash) {
          const prev = await lookup(p.txid);
          if (!prev?.outs[p.vout]) continue;
          hash = scriptHash(prev.outs[p.vout].script);
        }
        for (const entry of await node._chainBackend.getScriptHashHistory(hash)) {
          if (entry.txid === p.expected || entry.txid === p.txid ||
              !(entry.height > 0 && node.currentBlockHeight - entry.height + 1 >= 6)) continue;
          const spender = await lookup(entry.txid);
          if (!spender || !inputs(spender).some(i => key(i) === key(p))) continue;
          const position = await node._chainBackend.getTransactionMerkleProof?.(entry.txid, entry.height);
          if (position?.blockHeight === entry.height && position.txIndex > 0) return true;
        }
      }
    }
    return false;
  }

  // With no surviving sibling, require two separate clean rounds. Check the
  // server's current header against the wallet's accepted tip each time.
  async function allGone(job, prior) {
    const server = node._chainBackend.electrum;
    const tip = server?.getBlockHeader?.();
    if (!server?.connectedToElectrum || !tip?.height || tip.height !== node.currentBlockHeight ||
        !/^[0-9a-f]{160}$/i.test(tip.hex) || !server.getBlockHex) return false;
    const fresh = await server.getBlockHex({ height: tip.height });
    if (fresh.isErr() || fresh.value !== tip.hex || node._chainBackend.electrum !== server) return false;
    const now = Date.now();
    if (prior?.server === server && tip.height >= prior.height && now >= prior.time) {
      if (now - prior.time >= 5000) return true;
      absence.set(job.txid, prior);
    } else {
      absence.set(job.txid, { time: now, height: tip.height, server });
    }
    return false;
  }

  async function inspect(job) {
    const found = matches(job);
    if (!found.length) {
      if (!job.dormant && !job.txid) update(job, null);
      return;
    }
    if (found.length !== 1) return;
    const channel = found[0];
    const s = channel.getFullState();
    if (channel.isFundingKnownOnChain() || s.localChannelReady) {
      if (job.dormant) node.liftFundingMissingHold(s.channelId, job.txid);
      update(job, null);
      return;
    }
    if (!job.txid) job = await rememberParents(job);
    if (!s.fundingTxid || !s.channelId || !eligible(channel)) return;
    const id = reverse(s.fundingTxid);
    if (job.txid && job.txid !== id) return;
    const raw = s.pendingFundingTxHex || node.pendingFundingTxs.get(hex(s.fundingTxid))?.txHex || s.fundingTxHex;
    if (!raw) return;
    const child = decode(raw);
    if (child.getId() !== id || !child.outs[s.fundingOutputIndex] ||
        !child.ins.every(i => i.witness?.length || i.script?.length)) return;
    if (!job.txid) {
      const spent = new Set(inputs(child).map(key));
      const coins = job.coins.filter(c => spent.has(key(c)));
      if (!coins.some(c => c.pending)) return update(job, null);
      job = await provider.runSelection(async () => {
        if (closed || matches(job)[0] !== channel || !eligible(channel) ||
            hex(channel.getFullState().fundingTxid) !== reverse(id)) return job;
        const frozen = freezes();
        return update(job, { ...job, txid: id, channelId: hex(s.channelId),
          coins: coins.map(c => ({ ...c, freeze: frozen.get(key(c)) })) });
      });
      if (!job.txid) return;
    }
    const valid = () => !closed && jobs.includes(job) && matches(job)[0] === channel &&
      eligible(channel) && hex(channel.getFullState().fundingTxid) === reverse(id);
    const backend = node._chainBackend;
    const prior = absence.get(id);
    absence.delete(id);
    const history = hash => backend.getScriptHashHistory(hash);
    const present = async () => (await history(scriptHash(child.outs[s.fundingOutputIndex].script)))
      .some(row => row.txid === id);
    if (await present()) {
      if (job.dormant && valid() && await lookup(id) && valid()) {
        job = await recover(job, valid);
        if (job.dormant || !valid()) return;
        nextPoll.delete(id);
        node.liftFundingMissingHold(s.channelId, id);
      }
      return;
    }
    if (!job.dormant) {
      let missing = 0;
      for (const coin of job.coins.filter(c => c.pending)) {
        if (!(await history(coin.scriptHash)).some(row => row.txid === coin.txid) && !await lookup(coin.txid)) {
          missing++;
        }
      }
      if (!missing) return;
      let returned = false;
      for (const coin of job.coins) {
        const rows = await backend.listUnspent(coin.scriptHash);
        if (rows.some(row => row.txid === coin.txid && row.outputIndex === coin.vout && row.valueSat === coin.value)) {
          returned = true;
          break;
        }
      }
      if (await lookup(id) || await present() || !valid()) return;
      if (!returned && !(missing === job.coins.length ? await allGone(job, prior) : await conflict(job))) return;
      if (!valid()) return;
      job = update(job, { ...job, dormant: true });
    }
    if (!valid()) return;
    if (!job.released) {
      node.quarantineMissingFunding(s.channelId, id, 'Wallet deposit missing');
      job = await release(job, valid);
    }
    if (job.released) {
      const previous = nextPoll.get(id);
      const tip = node.currentBlockHeight;
      const deep = previous?.tip === tip ? previous.deep : await conflict(job);
      const now = Date.now();
      const since = previous?.since ?? now;
      const delay = deep ? 300000 : now - since < 300000 ? 10000 : 60000;
      nextPoll.set(id, { tip, deep, since, after: now + delay });
    }
  }

  function check(background = false) {
    if (!checking) {
      checking = (async () => {
        if (!opening && !closed && node._chainBackend) {
          for (const job of [...jobs]) {
            if (background && job.dormant && job.released && nextPoll.get(job.txid)?.after > Date.now()) continue;
            try { await inspect(job); } catch (error) {
              node.emitStructuredLog?.('chain', 'early_funding_check_failed', { error: String(error) });
            }
          }
        }
        return opening || jobs.some(j => !j.dormant || !j.released);
      })().finally(() => { checking = undefined; });
    }
    return checking;
  }

  schedule();
  return {
    open, check, isDormant,
    close() { closed = true; clearInterval(timer); }
  };
}

module.exports = { installEarlyFundingRecovery };
