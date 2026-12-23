'use strict';

/**
 * Opt-in seed-encrypted cloud backup for Chicory Desktop.
 * Each wallet is encrypted with a key derived from its own BIP-39 recovery
 * phrase (CHICORYSEED1) so users never need a second backup password and no
 * seed phrase is ever written to the cloud.
 *
 *  - 'folder': writes atomically to a user-chosen synced cloud folder
 *    (iCloud Drive, Dropbox, Google Drive, Nextcloud, Syncthing, or local).
 *  - 'webdav': uploads/downloads over HTTPS WebDAV (Nextcloud, OwnCloud, etc.).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const seedBackup = require('./seed-backup');

const REQUEST_TIMEOUT_MS = 30_000;

function failure(code, message, status = 400) {
	return Object.assign(new Error(message), { code, statusCode: status });
}

function normalizeCloudFolderUrl(rawUrl) {
	const trimmed = String(rawUrl || '').trim();
	if (!trimmed) throw failure('BAD_CLOUD_URL', 'Enter a WebDAV or Nextcloud folder URL.');
	let parsed;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw failure('BAD_CLOUD_URL', 'Enter a valid https:// or http:// WebDAV URL.');
	}
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw failure('BAD_CLOUD_URL', 'Cloud backup URLs must use https:// or http://.');
	}
	if (parsed.username || parsed.password) {
		throw failure('BAD_CLOUD_URL', 'Enter username and password in the separate fields instead of the URL.');
	}
	if (!parsed.pathname.endsWith('/')) {
		parsed.pathname = `${parsed.pathname}/`;
	}
	return parsed.toString();
}

function targetFileUrl(folderUrl, filename) {
	const base = normalizeCloudFolderUrl(folderUrl);
	const parsed = new URL(base);
	parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/${filename}`;
	return parsed.toString();
}

function normalizeFolderDir(rawPath) {
	const trimmed = String(rawPath || '').trim();
	if (!trimmed) throw failure('BAD_CLOUD_FOLDER', 'Choose a cloud or local folder path.');
	const expanded = trimmed.startsWith('~/') ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
	const resolved = path.resolve(expanded);
	return resolved.toLowerCase().endsWith('.chicory') ? path.dirname(resolved) : resolved;
}

function detectedCloudFolders() {
	const home = os.homedir();
	const candidates = [
		{ label: 'iCloud Drive', dir: path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs') },
		{ label: 'Dropbox', dir: path.join(home, 'Dropbox') },
		{ label: 'Google Drive', dir: path.join(home, 'Google Drive') },
		{ label: 'Nextcloud', dir: path.join(home, 'Nextcloud') },
		{ label: 'OneDrive', dir: path.join(home, 'OneDrive') }
	];
	return candidates
		.filter((c) => {
			try {
				return fs.statSync(c.dir).isDirectory();
			} catch {
				return false;
			}
		})
		.map((c) => ({ label: c.label, path: path.join(c.dir, 'Chicory') }));
}

function authHeaders(username, password) {
	const headers = {};
	if (username || password) {
		const token = Buffer.from(`${username || ''}:${password || ''}`, 'utf8').toString('base64');
		headers.Authorization = `Basic ${token}`;
	}
	return headers;
}

class CloudBackupStore {
	constructor(dataDir, { fetchImpl = globalThis.fetch } = {}) {
		this.file = path.join(dataDir, 'cloud-backup.json');
		this.fetchImpl = fetchImpl;
		this.state = this._load();
	}

	_load() {
		try {
			const raw = fs.readFileSync(this.file, 'utf8');
			const parsed = JSON.parse(raw);
			if (parsed && typeof parsed === 'object') return parsed;
		} catch {
			// Not configured yet.
		}
		return {
			enabled: false,
			provider: 'folder',
			folderPath: '',
			url: '',
			username: '',
			password: '',
			autoSync: true,
			lastSyncAt: null,
			lastError: null,
			lastWalletCount: 0
		};
	}

	_save() {
		fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
		const tmp = `${this.file}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
		fs.renameSync(tmp, this.file);
		try {
			fs.chmodSync(this.file, 0o600);
		} catch {}
	}

	publicStatus() {
		return {
			enabled: this.state.enabled === true,
			provider: this.state.provider === 'webdav' ? 'webdav' : 'folder',
			encryption: 'seed-derived',
			folderPath: this.state.folderPath || '',
			url: this.state.url || '',
			username: this.state.username || '',
			hasPassword: Boolean(this.state.password),
			autoSync: this.state.autoSync !== false,
			lastSyncAt: this.state.lastSyncAt || null,
			lastError: this.state.lastError || null,
			lastWalletCount: Number(this.state.lastWalletCount || 0),
			detectedFolders: detectedCloudFolders()
		};
	}

	configure(input = {}) {
		if (input.enabled === false) {
			this.state = {
				...this.state,
				enabled: false,
				autoSync: input.autoSync === undefined ? this.state.autoSync : input.autoSync === true,
				lastError: null
			};
			if (input.clearSecrets === true) {
				this.state.password = '';
			}
			this._save();
			return this.publicStatus();
		}

		const provider = input.provider === 'webdav' ? 'webdav' : 'folder';
		const nextAutoSync = input.autoSync !== undefined ? input.autoSync === true : this.state.autoSync !== false;

		if (provider === 'folder') {
			const nextFolder = input.folderPath !== undefined ? normalizeFolderDir(input.folderPath) : this.state.folderPath;
			if (!nextFolder) throw failure('BAD_CLOUD_FOLDER', 'Choose a cloud or local folder path.');
			this.state = {
				...this.state,
				enabled: true,
				provider: 'folder',
				folderPath: nextFolder,
				autoSync: nextAutoSync,
				lastError: null
			};
		} else {
			const nextUrl = input.url !== undefined ? normalizeCloudFolderUrl(input.url) : this.state.url;
			if (!nextUrl) throw failure('BAD_CLOUD_URL', 'Enter a WebDAV or Nextcloud folder URL.');
			const nextUsername = input.username !== undefined ? String(input.username).trim() : this.state.username;
			const nextPassword = input.password !== undefined ? String(input.password) : this.state.password;
			this.state = {
				...this.state,
				enabled: true,
				provider: 'webdav',
				url: nextUrl,
				username: nextUsername,
				password: nextPassword,
				autoSync: nextAutoSync,
				lastError: null
			};
		}
		this._save();
		return this.publicStatus();
	}

	async uploadFiles(items) {
		if (!this.state.enabled) {
			throw failure('CLOUD_NOT_CONFIGURED', 'Enable cloud backup in Settings first.', 409);
		}
		if (this.state.provider === 'folder') {
			const dir = this.state.folderPath;
			if (!dir) throw failure('BAD_CLOUD_FOLDER', 'Choose a cloud or local folder path.');
			try {
				fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
				for (const { filename, archive } of items) {
					const target = path.join(dir, filename);
					const tmp = `${target}.tmp-${process.pid}`;
					fs.writeFileSync(tmp, archive, { mode: 0o600 });
					fs.renameSync(tmp, target);
				}
				this.state.lastSyncAt = new Date().toISOString();
				this.state.lastError = null;
				this.state.lastWalletCount = items.length;
				this._save();
				return this.publicStatus();
			} catch (err) {
				this.state.lastError = err.message || 'Could not write encrypted cloud backup file.';
				this._save();
				throw failure('CLOUD_UPLOAD_FAILED', this.state.lastError, 500);
			}
		}

		try {
			for (const { filename, archive } of items) {
				const destUrl = targetFileUrl(this.state.url, filename);
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
				try {
					const res = await this.fetchImpl(destUrl, {
						method: 'PUT',
						headers: {
							'Content-Type': 'application/octet-stream',
							...authHeaders(this.state.username, this.state.password)
						},
						body: archive,
						signal: controller.signal
					});
					if (!res.ok) {
						const detail = await res.text().catch(() => '');
						throw failure(
							'CLOUD_UPLOAD_FAILED',
							`Cloud server rejected the backup (HTTP ${res.status})${detail ? `: ${detail.slice(0, 120)}` : ''}.`,
							502
						);
					}
				} finally {
					clearTimeout(timer);
				}
			}
			this.state.lastSyncAt = new Date().toISOString();
			this.state.lastError = null;
			this.state.lastWalletCount = items.length;
			this._save();
			return this.publicStatus();
		} catch (err) {
			const message = err.name === 'AbortError'
				? 'Cloud backup timed out before the server responded.'
				: (err.message || 'Cloud backup upload failed.');
			this.state.lastError = message;
			this._save();
			if (err.code) throw err;
			throw failure('CLOUD_UPLOAD_FAILED', message, 502);
		}
	}

	async downloadFile(filename, { provider, folderPath, url, username, password } = {}) {
		const activeProvider = provider || (url ? 'webdav' : folderPath ? 'folder' : this.state.provider);
		if (activeProvider === 'folder') {
			const dir = folderPath !== undefined ? normalizeFolderDir(folderPath) : this.state.folderPath;
			if (!dir) throw failure('BAD_CLOUD_FOLDER', 'Choose a cloud backup folder.');
			const target = path.join(dir, filename);
			if (!fs.existsSync(target)) {
				throw failure('CLOUD_NOT_FOUND', `No encrypted Chicory cloud backup matching that recovery phrase was found in ${dir}.`, 404);
			}
			const bytes = fs.readFileSync(target);
			if (bytes.length > seedBackup.MAX_ARCHIVE_BYTES) {
				throw failure('BACKUP_TOO_LARGE', 'The cloud backup file exceeds the supported size limit.', 413);
			}
			return bytes;
		}
		const baseUrl = url !== undefined ? normalizeCloudFolderUrl(url) : this.state.url;
		if (!baseUrl) throw failure('BAD_CLOUD_URL', 'Enter a WebDAV or Nextcloud folder URL.');
		const destUrl = targetFileUrl(baseUrl, filename);
		const user = username !== undefined ? String(username).trim() : this.state.username;
		const pass = password !== undefined ? String(password) : this.state.password;
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
		try {
			const res = await this.fetchImpl(destUrl, {
				method: 'GET',
				headers: authHeaders(user, pass),
				signal: controller.signal
			});
			if (res.status === 404) {
				throw failure('CLOUD_NOT_FOUND', 'No encrypted Chicory cloud backup matching that recovery phrase was found at that URL.', 404);
			}
			if (!res.ok) {
				throw failure('CLOUD_DOWNLOAD_FAILED', `Could not download backup from cloud server (HTTP ${res.status}).`, 502);
			}
			const bytes = Buffer.from(await res.arrayBuffer());
			if (bytes.length > seedBackup.MAX_ARCHIVE_BYTES) {
				throw failure('BACKUP_TOO_LARGE', 'The cloud backup file exceeds the supported size limit.', 413);
			}
			return bytes;
		} catch (err) {
			if (err.code) throw err;
			throw failure(
				'CLOUD_DOWNLOAD_FAILED',
				err.name === 'AbortError' ? 'Cloud backup download timed out.' : (err.message || 'Could not download cloud backup.'),
				502
			);
		} finally {
			clearTimeout(timer);
		}
	}
}

module.exports = {
	CloudBackupStore,
	normalizeCloudFolderUrl,
	targetFileUrl,
	normalizeFolderDir,
	detectedCloudFolders
};
