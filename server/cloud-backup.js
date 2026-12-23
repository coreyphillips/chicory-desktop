'use strict';

/**
 * Opt-in seed-encrypted automatic folder backup for Chicory Desktop.
 * Each wallet is encrypted with a key derived from its own BIP-39 recovery
 * phrase (CHICORYSEED1) so users never need a second backup password and no
 * seed phrase is ever written into the backup file.
 *
 * Writes atomically to a user-chosen folder (iCloud Drive, Dropbox, Google
 * Drive, Nextcloud desktop folder, OneDrive, or any local directory).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const seedBackup = require('./seed-backup');

function failure(code, message, status = 400) {
	return Object.assign(new Error(message), { code, statusCode: status });
}

function normalizeFolderDir(rawPath) {
	const trimmed = String(rawPath || '').trim();
	if (!trimmed) throw failure('BAD_CLOUD_FOLDER', 'Choose a backup folder path.');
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

class CloudBackupStore {
	constructor(dataDir) {
		this.file = path.join(dataDir, 'cloud-backup.json');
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
			folderPath: '',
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
			enabled: this.state.enabled === true && Boolean(this.state.folderPath),
			provider: 'folder',
			encryption: 'seed-derived',
			folderPath: this.state.folderPath || '',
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
			this._save();
			return this.publicStatus();
		}

		const nextAutoSync = input.autoSync !== undefined ? input.autoSync === true : this.state.autoSync !== false;
		const nextFolder = input.folderPath !== undefined ? normalizeFolderDir(input.folderPath) : this.state.folderPath;
		if (!nextFolder) throw failure('BAD_CLOUD_FOLDER', 'Choose a backup folder path.');
		this.state = {
			...this.state,
			enabled: true,
			folderPath: nextFolder,
			autoSync: nextAutoSync,
			lastError: null
		};
		this._save();
		return this.publicStatus();
	}

	async uploadFiles(items) {
		if (!this.state.enabled) {
			throw failure('CLOUD_NOT_CONFIGURED', 'Enable automatic backup in Settings first.', 409);
		}
		const dir = this.state.folderPath;
		if (!dir) throw failure('BAD_CLOUD_FOLDER', 'Choose a backup folder path.');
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
			this.state.lastError = err.message || 'Could not write encrypted backup file.';
			this._save();
			throw failure('CLOUD_UPLOAD_FAILED', this.state.lastError, 500);
		}
	}

	async downloadFile(filename, { folderPath } = {}) {
		const dir = folderPath !== undefined ? normalizeFolderDir(folderPath) : this.state.folderPath;
		if (!dir) throw failure('BAD_CLOUD_FOLDER', 'Choose a backup folder.');
		const target = path.join(dir, filename);
		if (!fs.existsSync(target)) {
			throw failure('CLOUD_NOT_FOUND', `No encrypted Chicory backup matching that recovery phrase was found in ${dir}.`, 404);
		}
		const bytes = fs.readFileSync(target);
		if (bytes.length > seedBackup.MAX_ARCHIVE_BYTES) {
			throw failure('BACKUP_TOO_LARGE', 'The backup file exceeds the supported size limit.', 413);
		}
		return bytes;
	}
}

module.exports = {
	CloudBackupStore,
	normalizeFolderDir,
	detectedCloudFolders
};
