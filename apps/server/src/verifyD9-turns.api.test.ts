/**
 * Independent verification D9 (D79): turns over the hook endpoints, the real plugin
 * script for user-prompt-submit, and hooks.json. Invented data.
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { startApi } from './test/api.js';
import { makeApps } from './test/app.js';

const REMOTE = 'git@github.com:example/spot-welder.git';
const gitHeaders = (head = 'h1', worktree = 'w1') => ({
  'x-heph-remote': REMOTE,
  'x-heph-head': head,
  'x-heph-worktree': worktree,
});

async function linked() {
  const api = await startApi();
  const p = await api.seed({ repos: ['example/spot-welder'] });
  const hook = (event: string, json: Record<string, unknown>, headers = gitHeaders()) =>
    api.agentReq('POST', `/hooks/v1/${event}`, { json, headers });
  const state = async () => (await api.uiReq('GET', `/api/projects/${p.id}`)).data.activityState;
  const since = new Date(api.clock.now - 6 * 3600_000).toISOString();
  const queue = async () =>
    (await api.uiReq('GET', `/api/claude-queue?since=${encodeURIComponent(since)}`)).data;
  return { ...api, p, hook, state, queue };
}

describe('verify D9: hook endpoints and turns', () => {
  it('a full turn over HTTP: waiting -> working -> waiting, in project, list and queue', async () => {
    const t = await linked();
    await t.hook('session-start', { session_id: 's1', source: 'startup' });
    expect(await t.state()).not.toBe('claude_working');
    expect((await t.queue()).running.map((x: { state: string }) => x.state)).toEqual(['waiting']);
    const r = await t.hook('user-prompt-submit', {
      session_id: 's1',
      hook_event_name: 'UserPromptSubmit',
      prompt: 'Aggiungi il test (inventato)',
      cwd: 'D:\\Git\\spot',
      transcript_path: 'C:\\x.jsonl',
      permission_mode: 'default',
    });
    expect(r.status).toBe(204);
    expect(r.data === '' || r.data === null || r.data === undefined).toBe(true);
    expect(await t.state()).toBe('claude_working');
    const list = await t.uiReq('GET', '/api/projects');
    const mine = (list.data as { id: number; activityState: string }[]).find(
      (x) => x.id === t.p.id,
    );
    expect(mine?.activityState).toBe('claude_working');
    expect((await t.queue()).running[0].state).toBe('working');
    await t.hook('stop', { session_id: 's1', stop_hook_active: false });
    expect(await t.state()).not.toBe('claude_working');
    expect((await t.queue()).running[0].state).toBe('waiting');
  });

  it('user-prompt-submit without a session id is refused and changes nothing', async () => {
    const t = await linked();
    const r = await t.hook('user-prompt-submit', { prompt: 'x' });
    expect(r.status).toBe(400);
    expect(await t.state()).not.toBe('claude_working');
  });

  it('pre-tool-use of a non-shell tool, or a shell tool without command, marks the turn', async () => {
    const t = await linked();
    await t.hook('session-start', { session_id: 's1' });
    await t.hook('pre-tool-use', { session_id: 's1', tool_name: 'Read', tool_use_id: 'r1' });
    expect(await t.state()).toBe('claude_working');
    await t.hook('stop', { session_id: 's1' });
    expect(await t.state()).not.toBe('claude_working');
    await t.hook('pre-tool-use', { session_id: 's1', tool_name: 'Bash', tool_input: {} });
    expect(await t.state()).toBe('claude_working');
  });

  it('post-tool-use alone does not start a turn', async () => {
    const t = await linked();
    await t.hook('session-start', { session_id: 's1' });
    await t.hook('post-tool-use', { session_id: 's1', tool_name: 'Bash', tool_use_id: 'x' });
    expect(await t.state()).not.toBe('claude_working');
  });

  it('SessionStart on resume or clear ends the turn; session-end closes it', async () => {
    const t = await linked();
    await t.hook('session-start', { session_id: 's1', source: 'startup' });
    await t.hook('user-prompt-submit', { session_id: 's1', prompt: 'a' });
    await t.hook('session-start', { session_id: 's1', source: 'resume' });
    expect(await t.state()).not.toBe('claude_working');
    await t.hook('user-prompt-submit', { session_id: 's1', prompt: 'b' });
    await t.hook('session-end', { session_id: 's1', reason: 'prompt_input_exit' });
    expect(await t.state()).not.toBe('claude_working');
    expect((await t.queue()).running).toEqual([]);
  });

  it('two sessions on one project: Stop of one keeps the other working', async () => {
    const t = await linked();
    await t.hook('session-start', { session_id: 'a' });
    await t.hook('session-start', { session_id: 'b' });
    await t.hook('user-prompt-submit', { session_id: 'a', prompt: 'x' });
    await t.hook('user-prompt-submit', { session_id: 'b', prompt: 'y' });
    await t.hook('stop', { session_id: 'b' });
    expect(await t.state()).toBe('claude_working');
    const detail = await t.uiReq('GET', `/api/projects/${t.p.id}`);
    const flags = (detail.data.liveSessions as { sessionId: string; inTurn: boolean }[])
      .map((s) => [s.sessionId, s.inTurn])
      .sort();
    expect(flags).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });
});

describe('verify D9: hooks.json', () => {
  it('UserPromptSubmit runs the script with user-prompt-submit, no matcher, timeout 5', () => {
    const file = path.resolve(import.meta.dirname, '../../../plugin/hooks/hooks.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const groups = j.hooks.UserPromptSubmit;
    expect(groups).toHaveLength(1);
    expect(groups[0].matcher).toBeUndefined();
    expect(groups[0].hooks).toEqual([
      {
        type: 'command',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal hooks.json command
        command: 'bash "${CLAUDE_PLUGIN_ROOT}/scripts/heph-hook.sh" user-prompt-submit',
        timeout: 5,
      },
    ]);
  });
});

// ------------------------------------------------------------ real script

const SCRIPT = path.resolve(import.meta.dirname, '../../../plugin/scripts/heph-hook.sh');
const BASH = findBash();

function findBash(): string | null {
  if (process.env.HEPH_TEST_BASH) return process.env.HEPH_TEST_BASH;
  if (process.platform !== 'win32') return 'bash';
  for (const p of [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

async function startServer() {
  const t = makeApps();
  const token = await t.setup();
  const server = serve({ fetch: t.agent.fetch, port: 0, hostname: '127.0.0.1' }) as Server;
  await new Promise<void>((r) => server.once('listening', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(() => {
    server.closeAllConnections?.();
    server.close();
    t.cleanup();
  });
  return { ...t, token, url };
}

async function blackHole() {
  const sockets: net.Socket[] = [];
  const server = net.createServer((s) => {
    sockets.push(s);
    s.on('error', () => {});
    s.resume();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => {
    for (const s of sockets) s.destroy();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Answers every request with the given status and a body that must never reach stdout. */
async function noisy(status: number) {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () =>
      res.writeHead(status, { 'content-type': 'application/json' }).end('{"leak":"BODY"}'),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heph-vd9-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const gitIn = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: dir,
    encoding: 'utf8',
  });

function repo(remote: string | null = REMOTE): string {
  const dir = tempDir();
  gitIn(dir, 'init', '-q');
  if (remote) gitIn(dir, 'remote', 'add', 'origin', remote);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Spot welder (invented)\n');
  gitIn(dir, 'add', '.');
  gitIn(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function run(
  event: string,
  input: Record<string, unknown>,
  o: { url?: string; token?: string; cwd: string },
) {
  return new Promise<{ stdout: string; stderr: string; code: number; ms: number }>((resolve) => {
    const started = Date.now();
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CLAUDE_PLUGIN_OPTION_HEPH_URL;
    delete env.CLAUDE_PLUGIN_OPTION_HEPH_TOKEN;
    if (o.url !== undefined) env.CLAUDE_PLUGIN_OPTION_HEPH_URL = o.url;
    if (o.token !== undefined) env.CLAUDE_PLUGIN_OPTION_HEPH_TOKEN = o.token;
    const child = execFile(
      BASH as string,
      [SCRIPT, event],
      { cwd: o.cwd, env, timeout: 30_000 },
      (err, stdout, stderr) => {
        resolve({
          stdout: stdout.toString(),
          stderr: stderr.toString(),
          code: err && typeof err.code === 'number' ? err.code : 0,
          ms: Date.now() - started,
        });
      },
    );
    child.stdin?.end(JSON.stringify({ hook_event_name: event, cwd: o.cwd, ...input }));
  });
}

describe.skipIf(BASH === null)('verify D9: real hook script', { timeout: 120_000 }, () => {
  it('user-prompt-submit marks the turn, prints nothing, stop clears it', async () => {
    const s = await startServer();
    const p = await s.uiReq('POST', '/api/projects', {
      json: { name: 'Spot Welder', repos: ['example/spot-welder'] },
    });
    const cwd = repo();
    const o = { url: s.url, token: s.token, cwd };
    const state = () => s.d.projects.get(p.data.id).activityState;
    await run('session-start', { session_id: 'sd9', source: 'startup' }, o);
    expect(state()).not.toBe('claude_working');
    const r = await run(
      'user-prompt-submit',
      { session_id: 'sd9', prompt: 'Scrivi "ciao" e\nvai a capo: {} [] $HOME `x` (inventato)' },
      o,
    );
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeLessThan(4000);
    expect(state()).toBe('claude_working');
    expect(s.d.sessions.row('sd9')?.repo).toBe('example/spot-welder');
    const stop = await run('stop', { session_id: 'sd9', stop_hook_active: false }, o);
    expect(stop.code).toBe(0);
    expect(state()).not.toBe('claude_working');
  });

  it('first event of a session is user-prompt-submit (start missed): session linked and working', async () => {
    const s = await startServer();
    const p = await s.uiReq('POST', '/api/projects', {
      json: { name: 'Spot Welder', repos: ['example/spot-welder'] },
    });
    const cwd = repo();
    const r = await run(
      'user-prompt-submit',
      { session_id: 'late', prompt: 'x' },
      {
        url: s.url,
        token: s.token,
        cwd,
      },
    );
    expect(r.stdout).toBe('');
    expect(s.d.sessions.projectFor('late')).toBe(p.data.id);
    expect(s.d.projects.get(p.data.id).activityState).toBe('claude_working');
  });

  it('outside git and in a repo with no remote it still records the turn, silently', async () => {
    const s = await startServer();
    for (const cwd of [tempDir(), repo(null)]) {
      const r = await run(
        'user-prompt-submit',
        { session_id: `n-${cwd.length}`, prompt: 'x' },
        {
          url: s.url,
          token: s.token,
          cwd,
        },
      );
      expect(r).toMatchObject({ code: 0, stdout: '' });
      expect(s.d.sessions.row(`n-${cwd.length}`)?.inTurn).toBe(true);
    }
  });

  it('Heph hung: exits 0, silent, within the 5 s timeout', async () => {
    const url = await blackHole();
    const r = await run(
      'user-prompt-submit',
      { session_id: 's1', prompt: 'x' },
      {
        url,
        token: 'tok',
        cwd: repo(),
      },
    );
    expect(r).toMatchObject({ code: 0, stdout: '' });
    expect(r.ms).toBeLessThan(4000);
  });

  it('Heph answers an error or a body: nothing reaches stdout or stderr', async () => {
    for (const status of [200, 401, 404, 500]) {
      const f = await noisy(status);
      const r = await run(
        'user-prompt-submit',
        { session_id: 's1', prompt: 'x' },
        {
          url: f.url,
          token: 'tok',
          cwd: repo(),
        },
      );
      expect(r, `HTTP ${status}`).toMatchObject({ code: 0, stdout: '', stderr: '' });
      expect(f.seen).toEqual(['POST /hooks/v1/user-prompt-submit']);
    }
  });

  it('not configured or Heph down: exit 0, nothing printed', async () => {
    const cwd = repo();
    const none = await run('user-prompt-submit', { session_id: 's1', prompt: 'x' }, { cwd });
    expect(none).toMatchObject({ code: 0, stdout: '' });
    const down = await run(
      'user-prompt-submit',
      { session_id: 's1', prompt: 'x' },
      {
        url: 'http://127.0.0.1:9',
        token: 't',
        cwd,
      },
    );
    expect(down).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });
});
