import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Public, User } from '../../common/decorators/permissions.js';
import type { AuthRequest, CurrentUser } from '../../common/types.js';
import { AuthService } from './auth.service.js';
import {
  ForgotDto,
  LoginDto,
  ProfileDto,
  RegisterDto,
  ResetDto,
  RefreshDto,
  ValidateResetDto,
} from './auth.dto.js';

@Controller('auth')
export class AuthController {
  constructor(private readonly service: AuthService) {}
  @Public()
  @Post('register')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async register(
    @Body() dto: RegisterDto,
    @Req() req: AuthRequest,
  ) {
    return this.service.register(
        dto,
        req.headers['user-agent'] ?? '',
    );
  }
  @Public()
  @Post('login')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async login(
    @Body() dto: LoginDto,
    @Req() req: AuthRequest,
  ) {
    return this.service.login(
        dto,
        req.headers['user-agent'] ?? '',
    );
  }
  @Public()
  @Post('refresh')
  @HttpCode(200)
  async refresh(@Body() dto: RefreshDto) {
    return this.service.refresh(dto.refreshToken);
  }
  @Public()
  @Get('google/start')
  googleStart(@Res() res: Response) {
    const result = this.service.googleStart();
    return res.redirect(result.url);
  }
  @Get('google/link/start')
  googleLinkStart(@User() user: CurrentUser, @Res() res: Response) {
    const result = this.service.googleStart(user.id);
    return { url: result.url };
  }
  @Public()
  @Get('google/callback')
  async googleCallback(@Req() req: AuthRequest, @Res() res: Response) {
    try {
      const result = await this.service.googleCallback(
        req.query.code as string | undefined,
        req.query.state as string | undefined,
        undefined,
        undefined,
        undefined,
        req.headers['user-agent'] ?? '',
        undefined,
      );
      if ('linked' in result)
        return res.redirect(
          `${process.env.FRONTEND_URL}/profile?google_linked=1`,
        );
      return res.redirect(`${process.env.FRONTEND_URL}/google/callback#access=${encodeURIComponent(result.access)}&refresh=${encodeURIComponent(result.refresh)}`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Google sign-in failed';
      return res.redirect(
        `${process.env.FRONTEND_URL}/login?google_error=${encodeURIComponent(message)}`,
      );
    }
  }
  @Post('logout')
  @HttpCode(200)
  async logout(
    @User() user: CurrentUser,
  ) {
    await this.service.logout(user);
    return { message: 'Signed out' };
  }
  @Get('me') me(@User() user: CurrentUser) {
    return { id: user.id, email: user.email, name: user.name, role: user.role, preferred_language: user.preferred_language ?? 'EN' };
  }
  @Post('profile') profile(@User() user: CurrentUser, @Body() dto: ProfileDto) {
    return this.service.profile(user, dto.name, dto.preferred_language);
  }
  @Public()
  @Post('forgot-password')
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  forgot(@Body() dto: ForgotDto) {
    return this.service.forgot(dto.email);
  }
  @Public()
  @Post('reset-password')
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  reset(@Body() dto: ResetDto) {
    return this.service.reset(dto);
  }
  @Public()
  @Get('reset-password/validate')
  validateReset(@Query() dto: ValidateResetDto) {
    return this.service.validateReset(dto.token);
  }
}
