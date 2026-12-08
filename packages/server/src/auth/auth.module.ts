import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { AdminSessionService } from './admin-session.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { GraphqlAuthMiddleware } from './graphql-auth.middleware';
import { TrafficModule } from '../traffic/traffic.module';

export function jwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('必须设置 JWT_SECRET');
  return secret;
}

@Module({
  imports: [
    JwtModule.register({
      secret: jwtSecret(),
      signOptions: { expiresIn: (process.env.JWT_TTL ?? '12h') as unknown as number },
    }),
    // 登录请求要落流量库（控制台流量不进代理中间件）
    TrafficModule,
  ],
  controllers: [AuthController],
  providers: [AuthService, AdminSessionService, JwtAuthGuard, GraphqlAuthMiddleware],
  exports: [JwtModule, AuthService, AdminSessionService, JwtAuthGuard, GraphqlAuthMiddleware],
})
export class AuthModule {}
