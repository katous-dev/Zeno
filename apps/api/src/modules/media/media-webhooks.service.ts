import { createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { MediaHlsRenditionDto, MediaHlsStatus } from '@rustfs-cloud/shared';
import { AppError } from '../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';

const BLOCKED_EXACT_HOSTS = new Set([
	'localhost',
	'0.0.0.0',
	'metadata.google.internal',
	'metadata',
	'rustfs',
	'postgres',
	'redis',
	'media-gateway',
	'media-worker',
	'api',
	'web',
	'caddy',
	'mailpit',
]);

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;

export interface SendJobWebhookParams {
	userId: string;
	bucketId: string;
	assetId: string;
	jobId: string;
	objectKey: string;
	event: 'media.video.ready' | 'media.video.failed';
	hlsStatus: MediaHlsStatus;
	hlsUrl?: string | null;
	posterUrl?: string | null;
	hlsRenditions?: MediaHlsRenditionDto[] | null;
	derivedBytes?: number;
	durationMs?: number | null;
	width?: number | null;
	height?: number | null;
	error?: string | null;
	webhookUrl: string;
	signingSecret?: string | null;
}

export interface SendJobWebhookOptions {
	maxAttempts?: number;
	baseDelayMs?: number;
}

export interface SendJobWebhookResult {
	delivered: boolean;
	attempts: number;
	statusCode?: number;
	error?: string;
}

function isPrivateIpv4(ip: string): boolean {
	const octets = ip.split('.').map((part) => Number(part));
	if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
		return true;
	}
	const [a, b] = octets as [number, number, number, number];
	if (a === 0 || a === 10 || a === 127) {
		return true;
	}
	if (a === 100 && b >= 64 && b <= 127) {
		return true;
	}
	if (a === 169 && b === 254) {
		return true;
	}
	if (a === 172 && b >= 16 && b <= 31) {
		return true;
	}
	if (a === 192 && b === 168) {
		return true;
	}
	if (a === 192 && b === 0) {
		return true;
	}
	if (a === 198 && (b === 18 || b === 19)) {
		return true;
	}
	if (a >= 224) {
		return true;
	}
	return false;
}

function expandIpv6Words(ip: string): number[] | null {
	const zoneIndex = ip.indexOf('%');
	const cleanIp = zoneIndex === -1 ? ip : ip.slice(0, zoneIndex);
	const halves = cleanIp.split('::');
	if (halves.length > 2) {
		return null;
	}

	const parsePart = (part: string): number[] | null => {
		if (!part) {
			return [];
		}
		const segments = part.split(':');
		const words: number[] = [];
		for (let i = 0; i < segments.length; i++) {
			const seg = segments[i] ?? '';
			if (seg.includes('.')) {
				if (i !== segments.length - 1 || isIP(seg) !== 4) {
					return null;
				}
				const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = seg.split('.').map(Number);
				words.push(((o0 << 8) | o1) >>> 0);
				words.push(((o2 << 8) | o3) >>> 0);
			} else {
				if (!/^[0-9a-fA-F]{1,4}$/.test(seg)) {
					return null;
				}
				words.push(Number.parseInt(seg, 16));
			}
		}
		return words;
	};

	const left = parsePart(halves[0] ?? '');
	const right = halves.length === 2 ? parsePart(halves[1] ?? '') : [];
	if (!left || !right) {
		return null;
	}

	if (halves.length === 1) {
		return left.length === 8 ? left : null;
	}

	const missing = 8 - (left.length + right.length);
	if (missing < 1) {
		return null;
	}
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIp(ip: string): boolean {
	const family = isIP(ip);
	if (family === 4) {
		return isPrivateIpv4(ip);
	}
	if (family !== 6) {
		return true;
	}

	const words = expandIpv6Words(ip);
	if (!words) {
		return true;
	}

	const isAllZero = words.every((w) => w === 0);
	if (isAllZero) {
		return true;
	}

	const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
	if (isLoopback) {
		return true;
	}

	// IPv4-mapped (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
	const isV4Mapped =
		words.slice(0, 5).every((w) => w === 0) &&
		(words[5] === 0xffff || words[5] === 0);
	if (isV4Mapped) {
		const w6 = words[6] ?? 0;
		const w7 = words[7] ?? 0;
		const v4 = `${(w6 >> 8) & 0xff}.${w6 & 0xff}.${(w7 >> 8) & 0xff}.${w7 & 0xff}`;
		return isPrivateIpv4(v4);
	}

	const firstWord = words[0] ?? 0;
	// fc00::/7 (Unique Local Addresses)
	if ((firstWord & 0xfe00) === 0xfc00) {
		return true;
	}
	// fe80::/10 (Link-local)
	if ((firstWord & 0xffc0) === 0xfe80) {
		return true;
	}
	// ff00::/8 (Multicast)
	if ((firstWord & 0xff00) === 0xff00) {
		return true;
	}

	return false;
}

@Injectable()
export class MediaWebhooksService {
	private readonly logger = new Logger(MediaWebhooksService.name);

	constructor(@Inject(ENV_CONFIG) private readonly env: EnvConfig) {}

	async validateWebhookUrl(
		rawUrl: string,
		isProd = this.env.NODE_ENV === 'production',
	): Promise<URL> {
		let parsed: URL;
		try {
			parsed = new URL(rawUrl.trim());
		} catch {
			throw new AppError('VALIDATION_ERROR', 400, 'Invalid webhook URL');
		}

		if (parsed.username !== '' || parsed.password !== '') {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Webhook URL must not contain credentials',
			);
		}

		if (isProd) {
			if (parsed.protocol !== 'https:') {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'Webhook URL must use HTTPS in production',
				);
			}
		} else if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Webhook URL must use HTTP or HTTPS',
			);
		}

		const bareHost = parsed.hostname
			.replace(/^\[/, '')
			.replace(/\]$/, '')
			.replace(/\.+$/, '')
			.toLowerCase();

		if (
			!bareHost ||
			BLOCKED_EXACT_HOSTS.has(bareHost) ||
			bareHost.endsWith('.localhost') ||
			bareHost.endsWith('.local') ||
			bareHost.endsWith('.internal')
		) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Webhook URL targets a restricted internal host',
			);
		}

		if (isIP(bareHost) !== 0) {
			if (isPrivateOrReservedIp(bareHost)) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'Webhook URL must not target private, loopback, or link-local IPs',
				);
			}
			return parsed;
		}

		let resolved: Array<{ address: string; family: number }>;
		try {
			resolved = await dns.lookup(bareHost, { all: true });
		} catch {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Webhook URL hostname could not be resolved',
			);
		}

		if (!resolved || resolved.length === 0) {
			throw new AppError(
				'VALIDATION_ERROR',
				400,
				'Webhook URL hostname did not resolve to any IP address',
			);
		}

		for (const entry of resolved) {
			if (isPrivateOrReservedIp(entry.address)) {
				throw new AppError(
					'VALIDATION_ERROR',
					400,
					'Webhook URL resolves to a restricted private or loopback IP',
				);
			}
		}

		return parsed;
	}

	signWebhookPayload(
		secret: string,
		timestampSec: number,
		rawBody: string,
	): string {
		const digest = createHmac('sha256', secret)
			.update(`${timestampSec}.${rawBody}`, 'utf8')
			.digest('hex');
		return `sha256=${digest}`;
	}

	verifyWebhookSignature(
		secret: string,
		timestampSec: number,
		rawBody: string,
		signatureHeader: string,
	): boolean {
		const expected = this.signWebhookPayload(secret, timestampSec, rawBody);
		const expectedBuf = Buffer.from(expected, 'utf8');
		const actualBuf = Buffer.from(signatureHeader, 'utf8');
		if (expectedBuf.length !== actualBuf.length) {
			return false;
		}
		return timingSafeEqual(expectedBuf, actualBuf);
	}

	async sendJobWebhook(
		params: SendJobWebhookParams,
		opts?: SendJobWebhookOptions,
	): Promise<SendJobWebhookResult> {
		let validatedUrl: URL;
		try {
			validatedUrl = await this.validateWebhookUrl(params.webhookUrl);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.logger.warn(
				`Blocked webhook delivery for job ${params.jobId}: ${message}`,
			);
			return { delivered: false, attempts: 0, error: message };
		}

		const maxAttempts = Math.max(1, opts?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
		const baseDelayMs = Math.max(1, opts?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS);
		const rawBody = JSON.stringify({
			event: params.event,
			assetId: params.assetId,
			jobId: params.jobId,
			bucketId: params.bucketId,
			objectKey: params.objectKey,
			hlsStatus: params.hlsStatus,
			hlsUrl: params.hlsUrl ?? null,
			posterUrl: params.posterUrl ?? null,
			hlsRenditions: params.hlsRenditions ?? null,
			derivedBytes: params.derivedBytes ?? 0,
			durationMs: params.durationMs ?? null,
			width: params.width ?? null,
			height: params.height ?? null,
			error: params.error ?? null,
			occurredAt: new Date().toISOString(),
		});

		let lastError: string | undefined;
		let lastStatusCode: number | undefined;

		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const timestampSec = Math.floor(Date.now() / 1000);
			const headers: Record<string, string> = {
				'Content-Type': 'application/json',
				'User-Agent': 'Zeno-Media-Webhook/1.0',
				'X-Zeno-Timestamp': String(timestampSec),
				'X-Zeno-Event': params.event,
			};
			if (params.signingSecret) {
				headers['X-Zeno-Signature'] = this.signWebhookPayload(
					params.signingSecret,
					timestampSec,
					rawBody,
				);
			}

			try {
				const res = await fetch(validatedUrl.toString(), {
					method: 'POST',
					headers,
					body: rawBody,
					redirect: 'error',
					signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
				});
				lastStatusCode = res.status;
				await res.body?.cancel().catch(() => undefined);

				if (res.ok) {
					return { delivered: true, attempts: attempt, statusCode: res.status };
				}

				if (res.status >= 400 && res.status < 500 && res.status !== 429) {
					return {
						delivered: false,
						attempts: attempt,
						statusCode: res.status,
						error: `Webhook rejected with HTTP ${res.status}`,
					};
				}

				lastError = `Webhook returned HTTP ${res.status}`;
			} catch (err) {
				lastError = err instanceof Error ? err.message : String(err);
			}

			if (attempt < maxAttempts) {
				const delayMs = baseDelayMs * 2 ** (attempt - 1);
				await new Promise((resolve) => setTimeout(resolve, delayMs));
			}
		}

		this.logger.warn(
			`Webhook delivery exhausted ${maxAttempts} attempts for job ${params.jobId}: ${lastError ?? 'unknown error'}`,
		);
		return {
			delivered: false,
			attempts: maxAttempts,
			...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
			error: lastError,
		};
	}
}
