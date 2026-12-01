export class CommandRunner {
  constructor({ router, activity, redact }) {
    this.router = router;
    this.activity = activity;
    this.redact = redact;
  }

  async run(input) {
    const text = typeof input === 'string' ? input.trim() : '';
    if (!text) return { ok: false, via: 'none', text: '请输入一条指令。' };

    const started = Date.now();
    const runId = this.activity.record({ kind: 'command', title: this.redact(text), status: 'running' });
    let result;
    try {
      result = await this.router.run(text, runId);
    } catch (err) {
      result = { ok: false, via: 'none', text: `执行失败：${err.message}` };
    }
    result.text = this.redact(result.text);
    this.activity.complete(runId, result, Date.now() - started);
    return result;
  }
}
