import { HttpException, Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import bcrypt from 'bcryptjs';
import { PrismaService } from '../prisma/prisma.service';
import { AdminSessionService } from './admin-session.service';
import { PluginKernelService } from '../plugins/kernel/plugin-kernel.service';

interface IpState {
  windowStart: number;
  windowCount: number;
  lockedUntil: number;
}

export interface LoginResult {
  /** 签发的 JWT（含 sid），由 controller 写入 HttpOnly cookie */
  token: string;
  /** 本次会话的 HMAC 密钥，通过响应体交给前端（前端只放内存） */
  signKey: string;
  /** 会话 id，同时写在 JWT 的 sid 里 */
  sid: string;
}

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 5;
const MAX_FAILURES = 10;
const LOCK_MS = 15 * 60_000;

/**
 * 管理端鉴权：
 * - 首次启动用 ADMIN_PASSWORD 生成 bcrypt 哈希写入 AdminUser（源码里不出现明文密码）
 * - 登录限流：同 IP 5 次/分钟；连续失败 10 次锁定 15 分钟（内存 + AuthAttempt 落库双写）
 * - 成功后建立管理会话（单点登录，顶掉旧会话）并签发带 sid 的 JWT
 * - 同时下发该会话专属的 HMAC signKey（响应体，前端不落 localStorage）
 */
@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);
  private readonly ipState = new Map<string, IpState>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly adminSession: AdminSessionService,
    /** v0.11.4 插件内核：登录成功触发 `identity:login`（Optional，单测与裁剪部署不受影响） */
    @Optional() private readonly pluginKernel?: PluginKernelService,
  ) {}

  async onModuleInit(): Promise<void> {
    const count = await this.prisma.adminUser.count();
    if (count > 0) return;
    const pwd = process.env.ADMIN_PASSWORD;
    if (!pwd) {
      throw new Error('首次启动必须提供 ADMIN_PASSWORD（用于初始化管理员密码哈希）');
    }
    await this.prisma.adminUser.create({ data: { passwordHash: await bcrypt.hash(pwd, 10) } });
    this.logger.log('已创建初始管理员（密码来自 ADMIN_PASSWORD，仅存 bcrypt 哈希）');
  }

  private stateFor(ip: string): IpState {
    this.pruneIpStates();
    let s = this.ipState.get(ip);
    if (!s) {
      s = { windowStart: Date.now(), windowCount: 0, lockedUntil: 0 };
      this.ipState.set(ip, s);
    }
    return s;
  }

  /**
   * 定期清理过期限流状态：窗口已过且未在锁定期内的条目直接删除，
   * 防止 Map 只增不减（伪造 XFF 可加速膨胀，审计 M-3）。
   */
  private lastPrune = 0;
  private pruneIpStates(): void {
    const now = Date.now();
    if (now - this.lastPrune < 60_000) return;
    this.lastPrune = now;
    for (const [key, st] of this.ipState) {
      if (st.lockedUntil <= now && now - st.windowStart > WINDOW_MS * 5) this.ipState.delete(key);
    }
  }

  async login(ip: string, password: string, userAgent: string | null = null): Promise<LoginResult> {
    const now = Date.now();
    const st = this.stateFor(ip);

    if (st.lockedUntil > now) {
      const mins = Math.ceil((st.lockedUntil - now) / 60_000);
      throw new HttpException({ status: 429, msg: `尝试次数过多，已锁定，请 ${mins} 分钟后再试` }, 429);
    }

    if (now - st.windowStart > WINDOW_MS) {
      st.windowStart = now;
      st.windowCount = 0;
    }
    st.windowCount += 1;
    if (st.windowCount > MAX_PER_WINDOW) {
      throw new HttpException({ status: 429, msg: '请求过于频繁（同 IP 5 次/分钟），请稍后再试' }, 429);
    }

    const admin = await this.prisma.adminUser.findFirst();
    const ok = admin ? await bcrypt.compare(password, admin.passwordHash) : false;

    await this.prisma.authAttempt.create({ data: { ip, success: ok } });

    if (!ok) {
      const fails = await this.prisma.authAttempt.count({
        where: { ip, success: false, ts: { gte: new Date(now - LOCK_MS) } },
      });
      if (fails >= MAX_FAILURES) {
        st.lockedUntil = now + LOCK_MS;
        this.logger.warn(`IP ${ip} 连续失败 ${fails} 次，锁定 15 分钟`);
        throw new HttpException({ status: 429, msg: '连续失败 10 次，已锁定 15 分钟' }, 429);
      }
      const left = MAX_FAILURES - fails;
      throw new HttpException({ status: 401, msg: `密码错误，剩余 ${left} 次尝试` }, 401);
    }

    st.windowCount = 0;
    st.lockedUntil = 0;

    // 单点登录：新建会话会顶掉其它所有未撤销会话
    const { sid, signKey } = await this.adminSession.create(ip, userAgent);
    const token = this.jwt.sign({ sub: 'admin', role: 'admin', sid });
    void this.pluginKernel?.runHook('identity:login', { ip, userAgent: userAgent ?? null, sid });
    return { token, signKey, sid };
  }

  /** 登出：撤销全部管理会话（单会话模型下等价于"下线当前浏览器"） */
  async logout(): Promise<void> {
    await this.adminSession.revokeAll();
  }

  ttlSeconds(): number {
    const raw = process.env.JWT_TTL ?? '12h';
    const m = /^(\d+)([smhd])$/.exec(raw.trim());
    if (!m) return 12 * 3600;
    const n = Number(m[1]);
    const unit = { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
    return n * unit;
  }
}
