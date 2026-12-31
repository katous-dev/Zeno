import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const KEY_VERSION = 'v1';
const IV_LENGTH_BYTES = 12;
const AUTH_TAG_LENGTH_BYTES = 16;

function deriveEncryptionKey(masterSecret: string): Buffer {
	if (!masterSecret || masterSecret.length < 32) {
		throw new Error(
			'Master encryption secret must be at least 32 characters long',
		);
	}
	return createHash('sha256').update(masterSecret, 'utf8').digest();
}

/**
 * Encrypts a plaintext secret using AES-256-GCM and encodes as `v1.<ivB64u>.<tagB64u>.<cipherB64u>`.
 */
export function encryptSecret(plaintext: string, masterSecret: string): string {
	const key = deriveEncryptionKey(masterSecret);
	const iv = randomBytes(IV_LENGTH_BYTES);
	const cipher = createCipheriv(ALGORITHM, key, iv);
	const encrypted = Buffer.concat([
		cipher.update(plaintext, 'utf8'),
		cipher.final(),
	]);
	const authTag = cipher.getAuthTag();

	return [
		KEY_VERSION,
		iv.toString('base64url'),
		authTag.toString('base64url'),
		encrypted.toString('base64url'),
	].join('.');
}

/**
 * Decrypts a `v1.<ivB64u>.<tagB64u>.<cipherB64u>` ciphertext produced by `encryptSecret`.
 */
export function decryptSecret(
	ciphertext: string,
	masterSecret: string,
): string {
	const parts = ciphertext.split('.');
	if (parts.length !== 4) {
		throw new Error('Invalid encrypted secret format');
	}

	const [version, ivB64u, tagB64u, cipherB64u] = parts;
	if (
		version !== KEY_VERSION ||
		!ivB64u ||
		!tagB64u ||
		cipherB64u === undefined
	) {
		throw new Error('Unsupported or malformed encrypted secret');
	}

	const key = deriveEncryptionKey(masterSecret);
	const iv = Buffer.from(ivB64u, 'base64url');
	const authTag = Buffer.from(tagB64u, 'base64url');
	const encrypted = Buffer.from(cipherB64u, 'base64url');

	if (
		iv.length !== IV_LENGTH_BYTES ||
		authTag.length !== AUTH_TAG_LENGTH_BYTES
	) {
		throw new Error('Invalid encrypted secret parameters');
	}

	const decipher = createDecipheriv(ALGORITHM, key, iv);
	decipher.setAuthTag(authTag);

	const decrypted = Buffer.concat([
		decipher.update(encrypted),
		decipher.final(),
	]);
	return decrypted.toString('utf8');
}
