import { TaskSync } from './task-sync.js';

type Ask = (label: string, secret?: boolean) => Promise<string>;
interface SyncOptions { interactive?: boolean; includeArchived?: boolean }
const text = (value: string) => value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');

// Reuse the desktop/service storage, encryption, locks and client namespaces.
export async function syncCommand(sync: TaskSync, command: 'setup' | 'session', ask: Ask, log: (line: string) => void,
  { interactive = !!process.stdin.isTTY && !!process.stdout.isTTY, includeArchived = false }: SyncOptions = {}) {
  if (sync.error) throw new Error(sync.error);
  if (command === 'setup') {
    const current = sync.snapshot();
    const kind = await ask(`存储方式 ssh / webdav [${current.kind}]：`) || current.kind;
    if (kind !== 'ssh' && kind !== 'webdav') throw new Error('请选择 ssh 或 webdav');
    const sameKind = kind === current.kind;
    const url = await ask(`${kind === 'ssh' ? 'SSH 别名或 user@hostname' : 'WebDAV 地址'} [${sameKind ? current.url : ''}]：`) || (sameKind ? current.url : '');
    const username = kind === 'webdav' ? await ask(`WebDAV 用户名 [${sameKind ? current.username : ''}]：`) || (sameKind ? current.username : '') : '';
    const secret = kind === 'webdav' ? await ask('WebDAV 应用密码（隐藏输入，原存储留空保留）：', true) : '';
    const passphrase = await ask('共享加密口令（至少 12 字符，已有口令留空保留）：', true);
    await sync.configure({ kind, url, username, secret, passphrase, enabled: true });
    log('已验证并保存共享同步存储；Codex 和 Claude Code 共用连接，会话选择各自独立。');
    return;
  }
  const config = sync.snapshot();
  if (!config.configured) throw new Error('尚未配置会话同步存储；请先运行 fd sync set up');
  if (!config.enabled) throw new Error('会话同步已暂停；运行 fd sync set up 重新启用');
  const list = await sync.list();
  const tasks = list.tasks.filter(task => includeArchived || !task.archived);
  const hidden = list.tasks.length - tasks.length;
  if (hidden) log(`已隐藏 ${hidden} 个已归档会话，使用 ${sync.client === 'claude' ? 'fd cc' : 'fd'} sync session --archived 查看。`);
  for (const [index, task] of tasks.entries()) log(`${index + 1}. [${task.enabled ? 'x' : ' '}] ${task.archived ? '[已归档] ' : ''}${text(task.title || task.id)} · ${task.id}`);
  if (interactive && tasks.length) {
    const answer = await ask('输入要同步的会话编号（逗号分隔，留空保留选择，- 暂停列表中的会话）：');
    if (answer) {
      const numbers = answer === '-' ? [] : answer.split(/[,，\s]+/);
      if (numbers.some(number => !/^\d+$/.test(number) || Number(number) < 1 || Number(number) > tasks.length))
        throw new Error('请输入列表中的有效会话编号');
      const selected = new Set(numbers.map(Number));
      for (const [index, task] of tasks.entries()) if (!!task.enabled !== selected.has(index + 1))
        await sync.select({ id: task.id, enabled: selected.has(index + 1) });
    }
  }
  const result = await sync.run();
  for (const task of result.tasks.filter(task => (includeArchived || !task.archived) && (task.enabled || task.remote)))
    log(`${text(task.title || task.id)} · ${task.status || 'pending'}${task.message ? ' · ' + text(task.message) : ''}`);
  if (result.error) throw new Error(result.error);
  const failed = result.tasks.filter(task => task.enabled && ['error', 'conflict'].includes(task.status));
  if (!includeArchived && failed.some(task => task.archived)) throw new Error('已归档会话同步失败，请加 --archived 查看详情或在桌面端处理冲突');
  if (failed.length) throw new Error('部分会话未同步成功，请检查上方错误或在桌面端处理冲突');
  const waiting = result.tasks.some(task => task.enabled && task.status !== 'synced');
  log(`${sync.client === 'claude' ? 'Claude Code' : 'Codex'} ${waiting ? '本轮同步结束，部分会话仍在等待客户端释放' : '会话同步完成'}；未选择的本机会话不会上传。`);
}
