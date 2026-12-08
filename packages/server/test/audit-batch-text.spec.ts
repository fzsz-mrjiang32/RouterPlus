import { describe, expect, it } from 'vitest';
import { auditActionText } from '../../web/src/utils/audit-text';

/**
 * F11.1 审计日志批量动作自然语言化——渲染侧锁定：
 * - 批量封禁/解封/标记/白名单渲染为「批量 XX 了 N 个 IP（1.2.3.4、5.6.7.8 …）」；
 * - >5 个 IP 折叠为前 3 个 + 「等 N 个」；
 * - 存量历史记录（拦截器遗留动作名 banIps / {"args":{ips:…}}）按同模板渲染，不回写数据；
 * - 未知动作回退 JSON 但不得出现空 args（`{"args":{}}` 只显示动作名）。
 */

/** 与 vue-i18n 等价的最小 t 桩：key + 按序拼接的参数，便于锁定「用哪个模板 + 传了什么参数」 */
const t = (key: string, params?: Record<string, string | number>): string => {
  if (params === undefined) return key;
  const flat = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return `${key}{${flat}}`;
};

const IPS_4 = ['1.2.3.4', '5.6.7.8', '9.10.11.12', '13.14.15.16'];
const IPS_8 = [...IPS_4, '17.18.19.20', '21.22.23.24', '25.26.27.28', '29.30.31.32'];
const LIST_4 = IPS_4.join('、');

describe('批量动作自然语言化（F11.1）', () => {
  it('批量封禁：≤5 个逐个列出，含真实 IP', () => {
    const text = auditActionText('ip.banBatch', JSON.stringify({ ips: IPS_4, count: 4 }), t);
    expect(text).toBe(`auditText.ipBanBatchList{count=4,list=${LIST_4}}`);
  });

  it('批量封禁：>5 个折叠为前 3 个 + 等 N 个', () => {
    const text = auditActionText('ip.banBatch', JSON.stringify({ ips: IPS_8, count: 8 }), t);
    expect(text).toContain(IPS_8[0]);
    expect(text).toContain(IPS_8[1]);
    expect(text).toContain(IPS_8[2]);
    expect(text).not.toContain(IPS_8[3]);
    expect(text).toContain('auditText.moreItems{n=8}');
  });

  it('IP 明细缺失时回退数量模板（count 优先，其次按列表长度）', () => {
    expect(auditActionText('ip.banBatch', JSON.stringify({ ips: [], count: 7 }), t)).toBe(
      'auditText.ipBanBatch{count=7}',
    );
    expect(auditActionText('ip.unbanBatch', JSON.stringify({ ips: IPS_4 }), t)).toBe(
      `auditText.ipUnbanBatchList{count=4,list=${LIST_4}}`,
    );
    expect(auditActionText('ip.unbanBatch', JSON.stringify({ ips: [], count: 0 }), t)).toBe(
      'auditText.ipUnbanBatch{count=0}',
    );
  });

  it('批量解封 / 标记 / 白名单（含移出白名单分支）', () => {
    expect(auditActionText('ip.tagBatch', JSON.stringify({ ips: IPS_4, count: 4 }), t)).toBe(
      `auditText.ipTagBatchList{count=4,list=${LIST_4}}`,
    );
    expect(
      auditActionText('ip.whitelistBatch', JSON.stringify({ ips: IPS_4, enabled: true, count: 4 }), t),
    ).toBe(`auditText.ipWhitelistBatchList{count=4,list=${LIST_4}}`);
    expect(
      auditActionText('ip.whitelistBatch', JSON.stringify({ ips: IPS_4, enabled: false, count: 4 }), t),
    ).toBe('auditText.ipWhitelistRemoveBatch{count=4}');
  });

  it('存量历史记录：拦截器遗留动作名与 {"args":{"ips":…}} 结构按新模板渲染', () => {
    const legacyDetail = JSON.stringify({ args: { ips: IPS_4, count: 4, method: 'drop', skipped: [] } });
    expect(auditActionText('banIps', legacyDetail, t)).toBe(
      `auditText.ipBanBatchList{count=4,list=${LIST_4}}`,
    );
    expect(auditActionText('unbanIps', legacyDetail, t)).toBe(
      `auditText.ipUnbanBatchList{count=4,list=${LIST_4}}`,
    );
    expect(auditActionText('tagIps', legacyDetail, t)).toBe(
      `auditText.ipTagBatchList{count=4,list=${LIST_4}}`,
    );
    expect(auditActionText('whitelistIps', legacyDetail, t)).toBe(
      `auditText.ipWhitelistBatchList{count=4,list=${LIST_4}}`,
    );
  });

  it('bannedIps（网关页查询字段名被旧拦截器误记）渲染为可读短句，不再是 {"args":{}}', () => {
    expect(auditActionText('bannedIps', '{"args":{}}', t)).toBe('auditText.bannedIpsQuery');
    expect(auditActionText('bannedIps', null, t)).toBe('auditText.bannedIpsQuery');
  });

  it('未知批量动作回退 JSON，但空 args 只显示动作名', () => {
    expect(auditActionText('someNewMutation', '{"args":{}}', t)).toBe('someNewMutation');
    expect(auditActionText('someNewMutation', '{"args":null}', t)).toBe('someNewMutation');
    expect(auditActionText('someNewMutation', '{}', t)).toBe('someNewMutation');
    expect(auditActionText('someNewMutation', null, t)).toBe('someNewMutation');
    // 有真实内容的 args 仍保留 JSON 明细
    expect(auditActionText('someNewMutation', '{"args":{"ids":["a","b"]}}', t)).toBe(
      'someNewMutation {"args":{"ids":["a","b"]}}',
    );
  });

  it('会话批量动作带数量明细', () => {
    expect(
      auditActionText('session.banDevicesBatch', JSON.stringify({ ids: [], devices: 3, ips: 5 }), t),
    ).toBe('auditText.sessionBanDevicesDetail{devices=3,ips=5}');
    expect(
      auditActionText('session.kickBatch', JSON.stringify({ ids: [], succeeded: 4, failed: 1 }), t),
    ).toBe('auditText.sessionKickBatchDetail{ok=4,failed=1}');
    expect(
      auditActionText('session.exportResponsesBatch', JSON.stringify({ ids: [], sessions: 6, deviceKeys: 2 }), t),
    ).toBe('auditText.sessionExportBatchDetail{n=6}');
  });

  it('F11.4 新动作：新建文件夹 / 重命名', () => {
    expect(auditActionText('file.createFolder', JSON.stringify({ name: '产品图片' }), t)).toBe(
      'auditText.fileCreateFolder{name=产品图片}',
    );
    expect(auditActionText('file.rename', JSON.stringify({ from: 'a.txt', to: 'b.txt' }), t)).toBe(
      'auditText.fileRenameDetail{to=b.txt}',
    );
  });
});
