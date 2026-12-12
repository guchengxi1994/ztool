import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { parseTime, formatWhen, humanSeconds, DEFAULT_SECONDS } from './time.js';

const execFileAsync = promisify(execFile);

// 定时关机走系统自带的 shutdown /s /t <秒数>：Windows 弹倒计时提示、shutdown /a 可撤销，
// ztool 退出后照样生效。定时休眠没有对应的开关（/h 与 /t 不能组合），落成一次性计划任务。
const SHUTDOWN_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'shutdown.exe');
const TASK_PATTERN = 'ztool_hibernate_*';
const NO_SHUTDOWN_PENDING = 1116;
const SHUTDOWN_ALREADY_SCHEDULED = 1190;
const SHUTDOWN_ERRORS = {
  5: '拒绝访问：当前用户没有关机权限',
  [NO_SHUTDOWN_PENDING]: '当前没有进行中的关机倒计时',
  [SHUTDOWN_ALREADY_SCHEDULED]: '已有进行中的关机倒计时',
};

// 本次运行里设置的关机时刻。Windows 不提供“是否有倒计时”的查询接口，插件重启后即丢失。
let pendingShutdown = null;

const REPLACEMENT = String.fromCharCode(0xfffd);
/** 控制台程序（shutdown / powercfg）的输出可能是 GBK，按需回退解码 */
function decodeConsole(buffer) {
  if (typeof buffer === 'string') return buffer;
  if (!buffer?.length) return '';
  const utf8 = new TextDecoder('utf-8').decode(buffer);
  if (!utf8.includes(REPLACEMENT)) return utf8;
  try {
    return new TextDecoder('gbk').decode(buffer);
  } catch {
    return utf8;
  }
}

async function runShutdown(args) {
  const options = { windowsHide: true, timeout: 15_000, encoding: 'buffer' };
  try {
    const { stdout, stderr } = await execFileAsync(SHUTDOWN_EXE, args, options);
    return { code: 0, text: decodeConsole(stdout) + decodeConsole(stderr) };
  } catch (err) {
    if (typeof err.code === 'number') {
      return { code: err.code, text: decodeConsole(err.stdout) + decodeConsole(err.stderr) };
    }
    throw new Error(`无法运行 shutdown.exe：${err.message}`);
  }
}

async function runPowerShell(script, vars = {}) {
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, ...vars }, windowsHide: true, timeout: 30_000, encoding: 'buffer' }
    );
    return decodeConsole(stdout).trim();
  } catch (err) {
    throw new Error(decodeConsole(err.stderr).trim().split(/\r?\n/)[0] || err.message);
  }
}

// 一次性计划任务：到点执行 shutdown /h。顺手清掉已经触发过的旧任务。
// 不开 StartWhenAvailable：错过的休眠不该在下次开机后补执行。
const REGISTER_TASK = `
$ErrorActionPreference = 'Stop'
$tasks = @(Get-ScheduledTask -TaskName '${TASK_PATTERN}' -ErrorAction SilentlyContinue)
foreach ($t in $tasks) {
  $info = Get-ScheduledTaskInfo -TaskName $t.TaskName
  if (-not $info.NextRunTime -or $info.NextRunTime -lt (Get-Date)) { $t | Unregister-ScheduledTask -Confirm:$false }
}
$trigger = New-ScheduledTaskTrigger -Once -At ([datetime]$env:ZT_AT)
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\\shutdown.exe') -Argument '/h'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $env:ZT_TASK -Trigger $trigger -Action $action -Settings $settings -Description 'ztool scheduled hibernate' | Out-Null
Write-Output 'ok'
`;

const LIST_TASKS = `
$ErrorActionPreference = 'Stop'
$out = foreach ($t in @(Get-ScheduledTask -TaskName '${TASK_PATTERN}' -ErrorAction SilentlyContinue)) {
  $info = Get-ScheduledTaskInfo -TaskName $t.TaskName
  @{ name = $t.TaskName; next = $(if ($info.NextRunTime) { $info.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss') } else { '' }) }
}
ConvertTo-Json -InputObject @($out) -Compress
`;

const REMOVE_TASKS = `
$ErrorActionPreference = 'Stop'
$tasks = @(Get-ScheduledTask -TaskName '${TASK_PATTERN}' -ErrorAction SilentlyContinue)
foreach ($t in $tasks) { $t | Unregister-ScheduledTask -Confirm:$false }
Write-Output $tasks.Count
`;

const pad = (n) => String(n).padStart(2, '0');
/** 计划任务触发时间用无时区的本地时间字符串，不受系统区域格式影响 */
const localIso = (date) =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;

/** 休眠没启用时，到点的 shutdown /h 会静默失败，所以设置前先看一眼（查不到就不拦） */
async function hibernateEnabled() {
  const powercfg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'powercfg.exe');
  let raw;
  try {
    ({ stdout: raw } = await execFileAsync(powercfg, ['/a'], { windowsHide: true, timeout: 15_000, encoding: 'buffer' }));
  } catch {
    return true;
  }
  const text = decodeConsole(raw);
  const cut = text.search(/没有以下|not available/i);
  const available = cut < 0 ? text : text.slice(0, cut);
  const missing = cut < 0 ? '' : text.slice(cut);
  return !/hibernate|休眠/i.test(missing) || /hibernate|休眠/i.test(available);
}

async function listTasks() {
  const out = await runPowerShell(LIST_TASKS);
  const parsed = out ? JSON.parse(out) : [];
  return (Array.isArray(parsed) ? parsed : [parsed])
    .filter((task) => task?.name)
    .map((task) => ({ ...task, next: task.next ? new Date(task.next.replace(' ', 'T')) : null }));
}

async function scheduleShutdown({ time, dryRun }) {
  const plan = parseTime(time) ?? {
    kind: 'default', seconds: DEFAULT_SECONDS, at: new Date(Date.now() + DEFAULT_SECONDS * 1000),
  };
  const args = ['/s', '/t', String(plan.seconds)];
  const when = `${plan.kind === 'clock' ? formatWhen(plan.at) : `${humanSeconds(plan.seconds)}后（${formatWhen(plan.at)}）`} 关机`;
  if (dryRun) return `【预演，未执行】shutdown ${args.join(' ')}\n将在 ${when}`;

  let result = await runShutdown(args);
  if (result.code === SHUTDOWN_ALREADY_SCHEDULED) {
    // 已有倒计时：撤销后按新时间重设
    await runShutdown(['/a']);
    result = await runShutdown(args);
  }
  if (result.code !== 0) {
    throw new Error(`${SHUTDOWN_ERRORS[result.code] || `shutdown 返回 ${result.code}`}${result.text ? `：${result.text}` : ''}`);
  }
  pendingShutdown = plan.at;
  return `已设置定时关机：${when}。Windows 会弹出倒计时提示，到点会强制关闭程序；到点前说“取消关机”即可撤销。`;
}

async function scheduleHibernate({ time, dryRun }) {
  const plan = parseTime(time);
  if (!plan) throw new Error('请说明什么时候休眠，例如“30 分钟后”“晚上 11 点”“明天早上 8 点”');
  const name = `ztool_hibernate_${Date.now()}`;
  if (dryRun) {
    return `【预演，未执行】将在 ${formatWhen(plan.at)} 创建一次性系统计划任务（${name}），到点执行 shutdown /h 休眠`;
  }
  if (!(await hibernateEnabled())) {
    throw new Error('系统没有启用休眠，可以在管理员终端运行 powercfg /h on 后重试');
  }
  await runPowerShell(REGISTER_TASK, { ZT_TASK: name, ZT_AT: localIso(plan.at) });
  return `已设置定时休眠：${formatWhen(plan.at)} 休眠（系统计划任务 ${name}，ztool 退出后仍生效）。到点前说“取消休眠”即可撤销。`;
}

/** “关机”“休眠”“全部”都可能被传进来（离线匹配会把整句话当参数），按关键词归类 */
function normalizeTarget(value) {
  const text = String(value ?? '');
  const shutdown = /关机|shutdown/i.test(text);
  const hibernate = /休眠|hibernate/i.test(text);
  return shutdown && !hibernate ? 'shutdown' : hibernate && !shutdown ? 'hibernate' : 'all';
}

async function cancelSchedules({ target }) {
  const scope = normalizeTarget(target);
  const lines = [];
  let failed = false;
  if (scope !== 'hibernate') {
    const res = await runShutdown(['/a']);
    pendingShutdown = null;
    if (res.code === 0) lines.push('已取消关机倒计时。');
    else if (res.code === NO_SHUTDOWN_PENDING) lines.push('当前没有进行中的关机倒计时。');
    else {
      failed = true;
      lines.push(`取消关机失败：${SHUTDOWN_ERRORS[res.code] || `shutdown /a 返回 ${res.code}`}${res.text ? `（${res.text}）` : ''}`);
    }
  }
  if (scope !== 'shutdown') {
    const count = Number(await runPowerShell(REMOVE_TASKS)) || 0;
    lines.push(count > 0 ? `已取消 ${count} 个定时休眠计划。` : '当前没有定时休眠计划。');
  }
  return { text: lines.join('\n'), failed };
}

async function listSchedules() {
  const now = new Date();
  const tasks = (await listTasks()).filter((task) => task.next > now);
  return [
    pendingShutdown > now
      ? `关机：${formatWhen(pendingShutdown, now)}（Windows 倒计时进行中）`
      : '关机：无记录（倒计时由 Windows 维护，ztool 重启后查不到；要撤销可直接说“取消关机”）',
    tasks.length
      ? tasks.map((task) => `休眠：${formatWhen(task.next, now)}（系统计划任务 ${task.name}）`).join('\n')
      : '休眠：无',
  ].join('\n');
}

const server = new McpServer({ name: 'power-schedule', version: '0.1.0' });
const reply = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const ok = (text) => reply(text);
const fail = (err) => reply(`失败: ${err.message}`, true);
const handle = (work) => async (args) => {
  try {
    return ok(await work(args));
  } catch (err) {
    return fail(err);
  }
};
const timeField = z.string().optional().describe(
  '时间描述：时长（“90分钟”“两小时后”“1.5小时”）或时刻（“22:00”“晚上10点”“明天早上8点”）'
);
const dryRunField = z.boolean().optional().describe('为 true 时只返回将要执行的计划，不真正设置');

server.tool(
  'schedule_shutdown',
  '定时关机：按用户说的时间安排 Windows 关机，时间可写时长（“90分钟”“两小时后”）或时刻（“22:00”“晚上10点”），不带时间默认 60 秒。关机前 Windows 会弹出倒计时提示。',
  { time: timeField, dryRun: dryRunField },
  handle(scheduleShutdown)
);

server.tool(
  'schedule_hibernate',
  '定时休眠：按用户说的时间安排 Windows 休眠，时间可写时长（“半小时后”“3小时”）或时刻（“23:00”“晚上11点”），由系统计划任务到点执行，ztool 退出后仍生效。',
  { time: timeField, dryRun: dryRunField },
  handle(scheduleHibernate)
);

server.tool(
  'cancel_schedules',
  '取消定时：撤销关机倒计时和休眠计划（取消关机 / 取消休眠 / 全部取消）',
  { target: z.string().optional().describe('取消哪一类：关机、休眠；不传 = 全部取消') },
  async (args) => {
    try {
      const { text, failed } = await cancelSchedules(args);
      return reply(text, failed);
    } catch (err) {
      return fail(err);
    }
  }
);

server.tool('list_schedules', '查看当前的定时计划：什么时候关机、什么时候休眠', {}, handle(listSchedules));

await server.connect(new StdioServerTransport());
