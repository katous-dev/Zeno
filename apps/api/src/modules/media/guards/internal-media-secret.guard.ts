import { createHash, timingSafeEqual } from 'node:crypto';
import {
	type CanActivate,
	type ExecutionContext,
	Inject,
	Injectable,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { AppError } from '../../../common/errors/app.error';
import { ENV_CONFIG, type EnvConfig } from '../../../config/env';

@Injectable()
export class InternalMediaSecretGuard implements CanActivate {
	private readonly expectedDigest: Buffer;

	constructor(@Inject(ENV_CONFIG) env: EnvConfig) {
		this.expectedDigest = createHash('sha256')
			.update(env.MEDIA_INTERNAL_WEBHOOK_SECRET, 'utf8')
			.digest();
	}

	canActivate(context: ExecutionContext): boolean {
		const req = context.switchToHttp().getRequest<FastifyRequest>();
		const rawHeader = req.headers['x-zeno-internal-secret'];
		const provided = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;

		if (typeof provided !== 'string' || provided.length === 0) {
			throw new AppError(
				'UNAUTHORIZED',
				401,
				'Missing internal media secret',
			);
		}

		const actualDigest = createHash('sha256')
			.update(provided, 'utf8')
			.digest();
		if (!timingSafeEqual(this.expectedDigest, actualDigest)) {
			throw new AppError(
				'UNAUTHORIZED',
				401,
				'Invalid internal media secret',
			);
		}

		return true;
	}
}
