import {
	type CanActivate,
	type ExecutionContext,
	Inject,
	Injectable,
	Optional,
	SetMetadata,
	createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { MediaApiKeyScope } from '@rustfs-cloud/shared';
import type { FastifyRequest } from 'fastify';
import { AppError } from '../../../common/errors/app.error';
import {
	type MediaAuthContext,
	MediaKeysService,
} from '../media-keys.service';

export const MEDIA_SCOPES_KEY = 'media_api_key_scopes';

export const RequireMediaScopes = (...scopes: MediaApiKeyScope[]) =>
	SetMetadata(MEDIA_SCOPES_KEY, scopes);

declare module 'fastify' {
	interface FastifyRequest {
		mediaAuth?: MediaAuthContext;
	}
}

export const CurrentMediaAuth = createParamDecorator(
	(_data: unknown, ctx: ExecutionContext): MediaAuthContext => {
		const req = ctx.switchToHttp().getRequest<FastifyRequest>();
		if (!req.mediaAuth) {
			throw new AppError(
				'UNAUTHORIZED',
				401,
				'Media API key authentication required',
			);
		}
		return req.mediaAuth;
	},
);

@Injectable()
export class MediaApiKeyGuard implements CanActivate {
	constructor(
		@Inject(MediaKeysService)
		private readonly mediaKeysService: MediaKeysService,
		@Optional() @Inject(Reflector) private readonly reflector?: Reflector,
	) {}

	async canActivate(context: ExecutionContext): Promise<boolean> {
		const req = context.switchToHttp().getRequest<FastifyRequest>();
		const authHeader = req.headers.authorization;
		if (!authHeader || !authHeader.startsWith('Bearer ')) {
			throw new AppError(
				'UNAUTHORIZED',
				401,
				'Missing or invalid Authorization header',
			);
		}

		const token = authHeader.slice('Bearer '.length).trim();
		if (!token) {
			throw new AppError('UNAUTHORIZED', 401, 'Missing media API key');
		}

		const mediaAuth = await this.mediaKeysService.authenticateApiKey(token);

		const requiredScopes = this.reflector?.getAllAndOverride<
			MediaApiKeyScope[]
		>(MEDIA_SCOPES_KEY, [context.getHandler(), context.getClass()]);
		if (
			requiredScopes &&
			requiredScopes.length > 0 &&
			!requiredScopes.every((scope) => mediaAuth.scopes.includes(scope))
		) {
			throw new AppError(
				'FORBIDDEN',
				403,
				'Media API key lacks required scope',
			);
		}

		req.mediaAuth = mediaAuth;
		return true;
	}
}
