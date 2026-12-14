import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 交互式 API 文档与后端接口防漂移（v2.0.0-a14）。
 *
 * 前端 utils/api-v1-endpoints.ts 是手工清单，容易随后端接口增删而过期。
 * 本 spec 从后端控制器源码解析真实端点，与前端清单比对集合，
 * 新增/删除/改名接口时若不同步文档即失败——避免"文档写的接口不存在 / 接口没进文档"。
 */
const WEB_SRC = path.resolve(fileURLToPath(import.meta.url), '../../../web/src');
const controllerSrc = readFileSync(
  path.resolve(fileURLToPath(import.meta.url), '../../src/api-keys/api-v1.controller.ts'),
  'utf8',
);
const endpointsSrc = readFileSync(path.join(WEB_SRC, 'utils/api-v1-endpoints.ts'), 'utf8');

/** 从控制器源码提取 `method path` 集合（NestJS 装饰器） */
function controllerEndpoints(): Set<string> {
  const out = new Set<string>();
  for (const m of controllerSrc.matchAll(/@(Get|Post|Put|Delete)\('([^']*)'\)/g)) {
    out.add(`${m[1].toUpperCase()} /${m[2]}`);
  }
  return out;
}

/** 从前端清单提取 `method path` 集合 */
function documentedEndpoints(): Set<string> {
  const out = new Set<string>();
  for (const m of endpointsSrc.matchAll(/method:\s*'(GET|POST|PUT|DELETE)',\s*path:\s*'([^']+)'/g)) {
    out.add(`${m[1]} ${m[2]}`);
  }
  return out;
}

describe('交互式 API 文档与后端接口一致', () => {
  const actual = controllerEndpoints();
  const documented = documentedEndpoints();

  it('后端接口被正确解析（防止正则失效导致空集合误判）', () => {
    expect(actual.size).toBeGreaterThanOrEqual(25);
  });

  it('文档清单覆盖所有后端接口', () => {
    const missing = [...actual].filter((e) => !documented.has(e));
    expect(missing, `文档缺少这些接口：${missing.join(', ')}`).toEqual([]);
  });

  it('文档没有指向不存在的接口', () => {
    const extra = [...documented].filter((e) => !actual.has(e));
    expect(extra, `文档含不存在的接口：${extra.join(', ')}`).toEqual([]);
  });
});
