import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { contentDisposition } from '../common/content-disposition';
import { TrafficService } from './traffic.service';
import { RawAccessGuard } from './raw-access.guard';

@Controller('raw')
@UseGuards(RawAccessGuard)
export class RawController {
  constructor(private readonly traffic: TrafficService) {}

  /**
   * 原始响应体：二进制按 base64 还原，文本按原编码返回。
   * ?side=req 返回原始请求体（GET 通常为空 buffer）；默认 resp。
   * ?inline=1 时改为内联响应，供媒体预览取字节（不重复实现解码逻辑）。
   * 鉴权双通道（F10.28）：既有控制台凭据（cookie/Bearer）或一次性 `?token=` 下载短链；
   * 裸 URL（无凭据无 token）由 RawAccessGuard 一律 401。
   */
  @Get(':id')
  async download(
    @Param('id') id: string,
    @Query('inline') inline: string | undefined,
    @Query('token') token: string | undefined,
    @Query('side') side: string | undefined,
    @Res() res: Response,
  ): Promise<void> {
    void token; // token 由 RawAccessGuard 统一校验，这里不重复解析
    const parsedSide = side === 'req' ? 'req' as const : 'resp' as const;
    const { buf, contentType, filename } = await this.traffic.rawBody(id, parsedSide);
    res.setHeader('content-type', contentType);
    res.setHeader('content-disposition', contentDisposition(filename, inline === '1'));
    res.setHeader('content-length', String(buf.length));
    res.end(buf);
  }
}
