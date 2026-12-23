'use strict';

/**
 * Seed-derived per-wallet encrypted cloud backup (CHICORYSEED1).
 *
 * Derives an AES-256-GCM key directly from the wallet's normalized BIP-39
 * recovery phrase using domain-separated HKDF-SHA256 so users never have to
 * create or remember a second backup password. The mnemonic itself is NEVER
 * written inside the cloud file; only wallet configuration, ranked primaries,
 * Electrum server, Quorum Guardian credentials, static channel backup, and
 * optional payment notes/history are stored.
 *
 * Layout (every header byte authenticated as GCM AAD):
 *   magic "CHICORYSEED1" (12) | version u8 (1) | flags u8 (0)
 *   | salt (16) | nonce (12) | ciphertext | authTag (16)
 */
const crypto = require('node:crypto');

const MAGIC = Buffer.from('CHICORYSEED1', 'utf8');
const FORMAT = 1;
const FLAGS = 0;
const KIND = 'chicory-seed-backup';
const HEADER_BYTES = MAGIC.length + 2 + 16 + 12;
const TAG_BYTES = 16;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const HKDF_SALT_PREFIX = Buffer.from('chicory-seed-backup-v1', 'utf8');
const HKDF_ENC_INFO = Buffer.from('chicory-seed-backup-aes256gcm-v1', 'utf8');
const HKDF_TAG_INFO = Buffer.from('chicory-cloud-tag-v1', 'utf8');

function failure(code, message, status = 400) {
	return Object.assign(new Error(message), { code, statusCode: status });
}

function normalizeMnemonic(mnemonic) {
	const cleaned = String(mnemonic || '')
		.normalize('NFKD')
		.trim()
		.toLowerCase()
		.replace(/\s+/g, ' ');
	if (cleaned.split(' ').filter(Boolean).length < 12) {
		throw failure('INVALID_MNEMONIC', 'Enter a valid 12-word or 24-word recovery phrase.');
	}
	return cleaned;
}

function deriveEncryptionKey(mnemonic, salt) {
	const ikm = Buffer.from(normalizeMnemonic(mnemonic), 'utf8');
	try {
		return Buffer.from(
			crypto.hkdfSync('sha256', ikm, Buffer.concat([HKDF_SALT_PREFIX, salt]), HKDF_ENC_INFO, 32)
		);
	} finally {
		ikm.fill(0);
	}
}

/**
 * Deterministic, privacy-preserving filename tag for a (seed, network) pair.
 * Allows restoring by recovery phrase alone without leaking nodeId or pubkey.
 */
function cloudWalletTag(mnemonic, network) {
	const ikm = Buffer.from(normalizeMnemonic(mnemonic), 'utf8');
	let tagKey;
	try {
		tagKey = Buffer.from(crypto.hkdfSync('sha256', ikm, HKDF_SALT_PREFIX, HKDF_TAG_INFO, 32));
		return crypto
			.createHmac('sha256', tagKey)
			.update(String(network || 'mainnet').toLowerCase())
			.digest('hex')
			.slice(0, 16);
	} finally {
		ikm.fill(0);
		if (tagKey) tagKey.fill(0);
	}
}

function cloudFilenameForWallet(mnemonic, network) {
	return `chicory-backup-${cloudWalletTag(mnemonic, network)}.chicory`;
}

function isSeedBackupArchive(archive) {
	return Buffer.isBuffer(archive) && archive.length >= HEADER_BYTES + TAG_BYTES && archive.subarray(0, MAGIC.length).equals(MAGIC);
}

function sealSeedBackup(payload, mnemonic) {
	if (!payload || payload.kind !== KIND || payload.format !== FORMAT || !payload.wallet) {
		throw failure('BAD_ARCHIVE', 'Invalid seed backup payload.');
	}
	const salt = crypto.randomBytes(16);
	const nonce = crypto.randomBytes(12);
	const key = deriveEncryptionKey(mnemonic, salt);
	const header = Buffer.concat([MAGIC, Buffer.from([FORMAT, FLAGS]), salt, nonce]);
	// Never embed the mnemonic inside a seed-derived cloud archive.
	const sanitized = {
		...payload,
		wallet: { ...payload.wallet }
	};
	delete sanitized.wallet.mnemonic;
	const plaintext = Buffer.from(JSON.stringify(sanitized), 'utf8');
	try {
		const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
		cipher.setAAD(header);
		const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
		const archive = Buffer.concat([header, body, cipher.getAuthTag()]);
		if (archive.length > MAX_ARCHIVE_BYTES) {
			throw failure('BACKUP_TOO_LARGE', 'This wallet backup exceeds the cloud size limit.', 413);
		}
		return archive;
	} finally {
		key.fill(0);
		plaintext.fill(0);
	}
}

function openSeedBackup(archive, mnemonic) {
	if (!Buffer.isBuffer(archive) || archive.length < HEADER_BYTES + TAG_BYTES || archive.length > MAX_ARCHIVE_BYTES) {
		throw failure('BAD_ARCHIVE', 'This is not a valid Chicory cloud backup, or it is damaged.');
	}
	if (!archive.subarray(0, MAGIC.length).equals(MAGIC)) {
		throw failure('BAD_ARCHIVE', 'This file is not a seed-encrypted Chicory cloud backup.');
	}
	const version = archive[MAGIC.length];
	if (version !== FORMAT) {
		throw failure('BAD_ARCHIVE', 'This cloud backup was written by an unsupported version of Chicory.');
	}
	const salt = archive.subarray(MAGIC.length + 2, MAGIC.length + 18);
	const nonce = archive.subarray(MAGIC.length + 18, HEADER_BYTES);
	const header = archive.subarray(0, HEADER_BYTES);
	const key = deriveEncryptionKey(mnemonic, salt);
	let plaintext;
	try {
		const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
		decipher.setAAD(header);
		decipher.setAuthTag(archive.subarray(archive.length - TAG_BYTES));
		plaintext = Buffer.concat([
			decipher.update(archive.subarray(HEADER_BYTES, archive.length - TAG_BYTES)),
			decipher.final()
		]);
	} catch {
		throw failure(
			'BAD_PASSPHRASE',
			'This recovery phrase does not unlock that cloud backup. Check the words and try again.',
			401
		);
	} finally {
		key.fill(0);
	}
	let parsed;
	try {
		parsed = JSON.parse(plaintext.toString('utf8'));
	} catch {
		throw failure('BAD_ARCHIVE', 'This cloud backup could not be parsed.');
	} finally {
		plaintext.fill(0);
	}
	if (!parsed || parsed.kind !== KIND || parsed.format !== FORMAT || !parsed.wallet || typeof parsed.wallet.network !== 'string') {
		throw failure('BAD_ARCHIVE', 'This cloud backup is missing wallet details.');
	}
	return parsed;
}

module.exports = {
	MAGIC,
	FORMAT,
	KIND,
	HEADER_BYTES,
	MAX_ARCHIVE_BYTES,
	normalizeMnemonic,
	cloudWalletTag,
	cloudFilenameForWallet,
	isSeedBackupArchive,
	sealSeedBackup,
	openSeedBackup
};
