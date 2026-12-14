/**
 * update.sh 非 root 运行加固（v2.0.0-a11）静态契约测试。
 *
 * 为什么用文本断言：真实建用户 / chown / 改 systemd 单元需要 root 且会改系统状态，
 * 单测里 unsafe。这里只钉住「不能被改坏的约定」：
 *   1. 创建专用系统用户 rpplus（nologin、无 home 目录创建）；
 *   2. 部署目录属主改为运行账号、.env 收紧到 600；
 *   3. systemd 单元幂等注入 User/Group 并 daemon-reload；
 *   4. 无 systemd 兜底优先用 runuser 切非 root，且失败有回退；
 *   5. 全程优雅降级：非 root / 关闭管理时跳过，不中断升级。
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const updateSh = readFileSync(path.join(ROOT, 'scripts/ota/update.sh'), 'utf8');

describe('update.sh 非 root 运行加固', () => {
  it('运行账号可配置，默认 rpplus，且 RP_MANAGE_USER 默认开启', () => {
    expect(updateSh).toContain('RP_RUN_USER="${RP_RUN_USER:-rpplus}"');
    expect(updateSh).toContain('RP_MANAGE_USER="${RP_MANAGE_USER:-1}"');
  });

  it('用 useradd 创建系统账号：nologin + no-create-home，且幂等（先查 getent）', () => {
    expect(updateSh).toMatch(/getent passwd "\$RP_RUN_USER"/);
    expect(updateSh).toContain('useradd --system --no-create-home --shell /usr/sbin/nologin');
  });

  it('仅 root 操作时用 id -u 判定', () => {
    expect(updateSh).toContain('rp_is_root()');
    expect(updateSh).toContain('id -u');
  });

  it('部署目录属主改为运行账号，.env 收紧到 600', () => {
    expect(updateSh).toContain('chown -R "$RP_RUN_USER:$RP_RUN_USER" "$INSTALL_DIR"');
    expect(updateSh).toMatch(/\.env.*chmod 600/);
  });

  it('systemd 单元幂等注入 User= / Group= 并 daemon-reload', () => {
    expect(updateSh).toContain('harden_systemd_unit');
    expect(updateSh).toMatch(/sed -i .*User=\$RP_RUN_USER/);
    expect(updateSh).toMatch(/sed -i .*Group=\$RP_RUN_USER/);
    expect(updateSh).toContain('systemctl daemon-reload');
  });

  it('无 systemd 兜底优先 runuser 切非 root，失败回退当前身份', () => {
    expect(updateSh).toContain('start_as_run_user');
    expect(updateSh).toContain('runuser -u "$RP_RUN_USER"');
    // 两处 nohup 兜底都改成「start_as_run_user 失败才回退」
    expect(updateSh.match(/if ! start_as_run_user "\$LOG_FILE"; then/g)?.length).toBe(2);
  });

  it('所有加固函数都在开头判断 RP_MANAGE_USER / root，实现优雅降级', () => {
    for (const fn of ['ensure_run_user', 'chown_install_dir', 'harden_systemd_unit', 'start_as_run_user']) {
      const idx = updateSh.indexOf(`${fn}()`);
      expect(idx, fn).toBeGreaterThan(0);
      const body = updateSh.slice(idx, idx + 400);
      expect(body, `${fn} 应检查 RP_MANAGE_USER`).toContain('RP_MANAGE_USER');
    }
  });

  it('守护函数在升级流程中确实被调用（用户创建 + chown + 单元加固）', () => {
    expect(updateSh).toMatch(/^ensure_run_user$/m);
    expect(updateSh).toMatch(/^chown_install_dir$/m);
    expect(updateSh).toContain('harden_systemd_unit "$SVC"');
  });

  // ---------------- v2.0.0-a12：非 root 绑定特权端口（80/443）修复 ----------------
  it('用 setcap 给 node 授予 cap_net_bind_service，覆盖 systemd 与 nohup 两种启动', () => {
    expect(updateSh).toContain('grant_port_binding()');
    expect(updateSh).toContain("setcap 'cap_net_bind_service=+ep'");
    // 必须在 chown 之后调用（chown 会清除文件能力），且在任何服务重启之前
    const chownRe = updateSh.search(/^chown_install_dir$/m);
    const grantRe = updateSh.search(/^grant_port_binding$/m);
    expect(chownRe, '存在 chown 调用').toBeGreaterThan(0);
    expect(grantRe, '存在 grant 调用').toBeGreaterThan(0);
    expect(grantRe, 'grant 必须在 chown 之后').toBeGreaterThan(chownRe);
  });

  it('node 在 root home 时复制到公共目录并注入 PATH，避免 rpplus 无法遍历 /root', () => {
    expect(updateSh).toMatch(/\/root\/\*/);
    expect(updateSh).toContain('.rp-bin');
    expect(updateSh).toContain('RP_NODE_DIR="$rpbindir"');
    expect(updateSh).toContain('Environment=PATH=$RP_NODE_DIR');
  });

  it('systemd 单元注入 AmbientCapabilities + CapabilityBoundingSet，补齐 a11 加固单元', () => {
    expect(updateSh).toContain('AmbientCapabilities=CAP_NET_BIND_SERVICE');
    expect(updateSh).toContain('CapabilityBoundingSet=CAP_NET_BIND_SERVICE');
    // 幂等判断必须同时要求 AmbientCapabilities，否则 a11 遗留单元（只有 User/Group）不会被补能力
    expect(updateSh).toMatch(/AmbientCapabilities=\.\*CAP_NET_BIND_SERVICE/);
  });

  it('回滚时撤销 systemd 单元加固，避免失败后服务以错误 User 起不来', () => {
    expect(updateSh).toContain('restore_hardened_unit()');
    expect(updateSh).toContain('HARDENED_UNIT_BAK="$unit_file.rpplus-bak"');
    // rollback 内调用（恢复服务之前）
    const rb = updateSh.slice(updateSh.indexOf('rollback()'), updateSh.indexOf('trap rollback ERR'));
    expect(rb).toContain('restore_hardened_unit');
  });
});
