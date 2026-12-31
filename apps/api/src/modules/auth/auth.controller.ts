import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  type AuthUser,
  forgotPasswordSchema,
  loginSchema,
  registerSchema,
  resendVerificationSchema,
  resetPasswordSchema,
  verifyEmailSchema,
} from '@rustfs-cloud/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { CurrentUser, JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { OriginCsrfGuard } from '../../common/guards/origin-csrf.guard';
import { RateLimit, RateLimitGuard } from '../../common/guards/rate-limit.guard';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import { AuthService, REFRESH_COOKIE_NAME, REFRESH_SESSION_TTL_SECONDS } from './auth.service';

@Controller('api/auth')
export class AuthController {
  private readonly secureCookie: boolean;

  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(ENV_CONFIG) env: EnvConfig,
  ) {
    this.secureCookie = env.NODE_ENV === 'production';
  }

  @Post('register')
  @UseGuards(RateLimitGuard)
  @RateLimit({ namespace: 'auth_register', limit: 15, windowSeconds: 300 })
  async register(@Body() body: unknown) {
    const input = registerSchema.parse(body);
    return this.authService.register(input);
  }

  @Post('verify-email')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ namespace: 'auth_verify', limit: 20, windowSeconds: 300 })
  async verifyEmail(@Body() body: unknown) {
    const input = verifyEmailSchema.parse(body);
    return this.authService.verifyEmail(input);
  }

  @Post('resend-verification')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ namespace: 'auth_resend', limit: 15, windowSeconds: 300 })
  async resendVerification(@Body() body: unknown) {
    const input = resendVerificationSchema.parse(body);
    return this.authService.resendVerification(input);
  }

  @Post('login')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ namespace: 'auth_login_ip', limit: 30, windowSeconds: 60 })
  async login(
    @Body() body: unknown,
    @Req() req: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ) {
    const input = loginSchema.parse(body);
    const result = await this.authService.login(input, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });

    this.setRefreshCookie(reply, result.refreshToken);

    return {
      accessToken: result.accessToken,
      user: result.user,
    };
  }

  @Post('refresh')
  @HttpCode(200)
  @UseGuards(OriginCsrfGuard, RateLimitGuard)
  @RateLimit({ namespace: 'auth_refresh', limit: 60, windowSeconds: 60 })
  async refresh(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
    const result = await this.authService.refresh(rawRefreshToken, {
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'] ?? null,
    });

    if (result.setCookieToken !== null) {
      this.setRefreshCookie(reply, result.setCookieToken);
    }

    return {
      accessToken: result.accessToken,
    };
  }

  @Post('logout')
  @HttpCode(200)
  @UseGuards(OriginCsrfGuard)
  async logout(@Req() req: FastifyRequest, @Res({ passthrough: true }) reply: FastifyReply) {
    const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
    await this.authService.logout(rawRefreshToken);

    reply.clearCookie(REFRESH_COOKIE_NAME, {
      path: '/api/auth',
      httpOnly: true,
      sameSite: 'lax',
      secure: this.secureCookie,
    });

    return { ok: true };
  }

  @Post('forgot-password')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ namespace: 'auth_forgot', limit: 15, windowSeconds: 300 })
  async forgotPassword(@Body() body: unknown) {
    const input = forgotPasswordSchema.parse(body);
    return this.authService.forgotPassword(input);
  }

  @Post('reset-password')
  @HttpCode(200)
  @UseGuards(RateLimitGuard)
  @RateLimit({ namespace: 'auth_reset', limit: 15, windowSeconds: 300 })
  async resetPassword(@Body() body: unknown) {
    const input = resetPasswordSchema.parse(body);
    return this.authService.resetPassword(input);
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  async me(@CurrentUser() user: AuthUser) {
    return this.authService.getMe(user);
  }

  private setRefreshCookie(reply: FastifyReply, rawToken: string): void {
    reply.setCookie(REFRESH_COOKIE_NAME, rawToken, {
      path: '/api/auth',
      httpOnly: true,
      sameSite: 'lax',
      secure: this.secureCookie,
      maxAge: REFRESH_SESSION_TTL_SECONDS,
    });
  }
}
