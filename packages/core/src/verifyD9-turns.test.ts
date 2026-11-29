/** Independent verification D9 (D79): a session is working only during a turn. Invented data. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UI } from './context.js';
import { DEFAULT_MIGRATIONS_DIR, openDb } from './db/index.js';
import { Domain } from './domain.js';
import type { HookFacts } from './sessions.js';
import { seedProject } from './test/fixtures.js';
import { makeDomain, type TestDomain } from './test/helpers.js';

let t: TestDomain;
const dirs: string[] = [];
afterEach(() => {
  t?.cleanup();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const MIN = 60_000;
const REMOTE = 'git@github.com:example/spot-welder.git';
const git = (head = 'h1', worktree = 'w1'): HookFacts => ({
  remote: REMOTE,
  cwd: '/work/spot',
  head,
  worktree,
});

function setup() {
  t = makeDomain();
  const p = seedProject(t.d, { repos: ['example/spot-welder'] });
  const since = new Date(t.clock.now - 6 * 60 * MIN).toISOString();
  const state = () => t.d.projects.get(p.id).activityState;
  const badge = () => t.d.projects.get(p.id).badge.kind;
  const inTurn = (sid: string) => t.d.sessions.row(sid)?.inTurn;
  const queue = () => t.d.sessions.queue({ since });
  return { ...t, p, since, state, badge, inTurn, queue };
}

describe('verify D9: turn lifecycle', () => {
  it('start waits; prompt works; stop waits again; the summary agrees with the queue', () => {
    const s = setup();
    s.d.hooks.sessionStart('a', git());
    expect(s.state()).not.toBe('claude_working');
    expect(s.badge()).not.toBe('claude_working');
    expect(s.queue().running[0]?.state).toBe('waiting');
    const list = s.d.projects.list({}).find((x) => x.id === s.p.id);
    expect(list?.activityState).not.toBe('claude_working');
    expect(list?.liveSessionIds).toEqual(['a']);

    s.d.sessions.promptSubmit('a', git());
    expect(s.state()).toBe('claude_working');
    expect(s.badge()).toBe('claude_working');
    expect(s.queue().running[0]?.state).toBe('working');
    expect(s.d.projects.list({}).find((x) => x.id === s.p.id)?.activityState).toBe(
      'claude_working',
    );

    s.d.hooks.stop('a', false, git());
    expect(s.state()).not.toBe('claude_working');
    expect(s.queue().running[0]?.state).toBe('waiting');
    // Still live: the session is open.
    expect(s.d.projects.get(s.p.id).liveSessions).toHaveLength(1);
  });

  it('a repeated prompt or SessionStart is idempotent', () => {
    const s = setup();
    s.d.sessions.promptSubmit('a', git());
    s.d.sessions.promptSubmit('a', git());
    expect(s.inTurn('a')).toBe(true);
    s.d.hooks.sessionStart('a', git());
    s.d.hooks.sessionStart('a', git());
    expect(s.inTurn('a')).toBe(false);
  });

  it('a session first seen by UserPromptSubmit (SessionStart missed) is working at once', () => {
    const s = setup();
    s.d.sessions.promptSubmit('late', git());
    expect(s.d.sessions.projectFor('late')).toBe(s.p.id);
    expect(s.state()).toBe('claude_working');
    expect(s.queue().running.map((x) => [x.sessionId, x.state])).toEqual([['late', 'working']]);
  });

  it('old plugin without UserPromptSubmit: a shell call (non-test) marks the turn, Stop clears it', () => {
    const s = setup();
    s.d.hooks.sessionStart('a', git());
    s.d.sessions.toolStart('a', 'tu1', 'git status', git());
    expect(s.state()).toBe('claude_working');
    s.d.sessions.toolEnd('a', 'tu1', git());
    expect(s.state()).toBe('claude_working'); // still within the turn
    s.d.hooks.stop('a', false, git());
    expect(s.state()).not.toBe('claude_working');
  });

  it('testing wins over working; after a test run the turn is still working', () => {
    const s = setup();
    s.d.hooks.sessionStart('a', git());
    s.d.sessions.toolStart('a', 'tu1', 'npm test', git());
    expect(s.state()).toBe('claude_testing');
    expect(s.queue().running[0]?.state).toBe('testing');
    s.d.sessions.toolEnd('a', 'tu1', git());
    expect(s.state()).toBe('claude_working');
    expect(s.queue().running[0]?.state).toBe('working');
    s.d.hooks.stop('a', false, git());
    expect(s.queue().running[0]?.state).toBe('waiting');
  });

  it('an MCP write marks the turn; on an ended session it changes nothing', () => {
    const s = setup();
    s.d.hooks.sessionStart('a', git());
    s.d.sessions.heartbeat('a');
    expect(s.state()).toBe('claude_working');
    s.d.sessions.end('a', 'prompt_input_exit');
    expect(s.inTurn('a')).toBe(false);
    s.d.sessions.heartbeat('a');
    expect(s.inTurn('a')).toBe(false);
    expect(s.d.projects.get(s.p.id).liveSessions).toEqual([]);
  });

  it('heartbeat on an unknown session creates nothing', () => {
    const s = setup();
    s.d.sessions.heartbeat('ghost');
    expect(s.d.sessions.row('ghost')).toBeUndefined();
  });

  it('D59 nudge loop: block, Claude writes the note (MCP), Stop with stop_hook_active -> waiting', () => {
    const s = setup();
    s.d.hooks.sessionStart('a', git('h1', 'w1'));
    s.d.sessions.promptSubmit('a', git('h1', 'w1'));
    s.clock.advance(MIN);
    const block = s.d.hooks.stop('a', false, git('h2', 'w2'));
    expect(block?.decision).toBe('block');
    // Claude continues the turn: the MCP write marks it again.
    s.d.sessions.heartbeat('a');
    s.d.diary.addNote(
      s.p.id,
      { body: 'Nota (inventata)' },
      { source: 'claude_code', sessionId: 'a' },
    );
    expect(s.state()).toBe('claude_working');
    expect(s.d.hooks.stop('a', true, git('h2', 'w2'))).toBeNull();
    expect(s.state()).not.toBe('claude_working');
    expect(s.queue().running[0]).toMatchObject({
      state: 'waiting',
      lastEntry: { body: 'Nota (inventata)' },
    });
  });

  it('interrupted turn (no Stop) stays working until expiry; expireStale clears it', () => {
    const s = setup();
    s.d.hooks.sessionStart('a', git());
    s.d.sessions.promptSubmit('a', git());
    const exp = s.d.settings.get().sessionExpiryMinutes;
    s.clock.advance((exp - 1) * MIN);
    expect(s.state()).toBe('claude_working');
    s.clock.advance(2 * MIN);
    // Past the window: not live any more, even before housekeeping runs.
    expect(s.state()).not.toBe('claude_working');
    expect(s.d.projects.get(s.p.id).liveSessions).toEqual([]);
    expect(s.queue().running).toEqual([]);
    expect(s.d.sessions.expireStale()).toBe(1);
    expect(s.d.sessions.row('a')).toMatchObject({ inTurn: false, endReason: 'expired' });
    // The user comes back with a new prompt: the session reopens and works.
    s.d.sessions.promptSubmit('a', git());
    expect(s.d.sessions.row('a')).toMatchObject({ endedAt: null, inTurn: true });
    expect(s.state()).toBe('claude_working');
  });

  it('an expired session resumed by SessionStart reopens waiting', () => {
    const s = setup();
    s.d.sessions.promptSubmit('a', git());
    s.clock.advance((s.d.settings.get().sessionExpiryMinutes + 5) * MIN);
    s.d.sessions.expireStale();
    s.d.hooks.sessionStart('a', git()); // claude --resume
    expect(s.d.sessions.row('a')).toMatchObject({ endedAt: null, inTurn: false });
    expect(s.queue().running.map((x) => x.state)).toEqual(['waiting']);
  });

  it('SessionEnd during a turn clears it and the queue moves it to ended', () => {
    const s = setup();
    s.d.sessions.promptSubmit('a', git());
    s.d.diary.addNote(s.p.id, { body: 'Fatto' }, { source: 'claude_code', sessionId: 'a' });
    s.clock.advance(MIN);
    s.d.sessions.end('a', 'other');
    expect(s.inTurn('a')).toBe(false);
    expect(s.queue()).toMatchObject({ running: [], ended: [{ sessionId: 'a', state: 'ended' }] });
  });

  it('parallel sessions: one waiting and one working -> project working; waiting listed after', () => {
    const s = setup();
    s.d.hooks.sessionStart('old', git());
    s.d.sessions.promptSubmit('old', git());
    s.clock.advance(MIN);
    s.d.hooks.sessionStart('new', git()); // newer, waiting
    s.clock.advance(MIN);
    s.d.hooks.sessionStart('newest', git());
    s.d.sessions.toolStart('newest', 'tu', 'npm test', git());
    expect(s.state()).toBe('claude_testing');
    expect(s.queue().running.map((x) => [x.sessionId, x.state])).toEqual([
      ['newest', 'testing'],
      ['old', 'working'],
      ['new', 'waiting'],
    ]);
    s.d.sessions.toolEnd('newest', 'tu', git());
    s.d.hooks.stop('newest', false, git());
    s.d.hooks.stop('old', false, git());
    expect(s.state()).not.toBe('claude_working');
    // Two waiting sessions: newest start first.
    expect(s.queue().running.map((x) => x.sessionId)).toEqual(['newest', 'new', 'old']);
    // A Stop of one session leaves another session's turn alone.
    s.d.sessions.promptSubmit('new', git());
    s.d.hooks.stop('old', false, git());
    expect(s.state()).toBe('claude_working');
  });

  it('a turn on an unlinked repo shows as working once the repo is linked', () => {
    t = makeDomain();
    const p = seedProject(t.d, { name: 'Banco' });
    const other: HookFacts = { remote: 'git@github.com:example/banco.git', cwd: '/w' };
    t.d.hooks.sessionStart('u', other);
    t.d.sessions.promptSubmit('u', other);
    expect(t.d.sessions.projectFor('u')).toBeNull();
    t.d.projects.linkRepo(p.id, { fullName: 'example/banco' }, UI);
    expect(t.d.sessions.projectFor('u')).toBe(p.id);
    expect(t.d.projects.get(p.id).activityState).toBe('claude_working');
    t.d.hooks.stop('u', false, other);
    expect(t.d.projects.get(p.id).activityState).not.toBe('claude_working');
  });

  it('briefing says which live session waits for the user', () => {
    const s = setup();
    s.d.hooks.sessionStart('aaaaaaaa-1', git());
    s.d.hooks.sessionStart('bbbbbbbb-2', git());
    s.d.sessions.promptSubmit('bbbbbbbb-2', git());
    const text = s.d.briefing.build({ project: s.p.id });
    expect(text).toMatch(/aaaaaaaa[^;]*\(waiting for the user\)/);
    expect(text).not.toMatch(/bbbbbbbb[^;]*\(waiting for the user\)/);
  });
});

/** A copy of drizzle/ holding migrations 0000-0004, as shipped before D79. */
function oldMigrations(root: string): string {
  const out = path.join(root, 'old-drizzle');
  fs.mkdirSync(path.join(out, 'meta'), { recursive: true });
  const journal = JSON.parse(
    fs.readFileSync(path.join(DEFAULT_MIGRATIONS_DIR, 'meta/_journal.json'), 'utf8'),
  );
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 4);
  for (const e of journal.entries as { idx: number; tag: string }[]) {
    fs.copyFileSync(
      path.join(DEFAULT_MIGRATIONS_DIR, `${e.tag}.sql`),
      path.join(out, `${e.tag}.sql`),
    );
    const snap = `${String(e.idx).padStart(4, '0')}_snapshot.json`;
    fs.copyFileSync(path.join(DEFAULT_MIGRATIONS_DIR, 'meta', snap), path.join(out, 'meta', snap));
  }
  fs.writeFileSync(path.join(out, 'meta/_journal.json'), JSON.stringify(journal));
  return out;
}

describe('verify D9: migration 0005 on an existing database', () => {
  it('an open session from before D79 is waiting after the upgrade and hooks work on it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heph-mig-'));
    dirs.push(root);
    const file = path.join(root, 'heph.db');
    const old = openDb({ file, migrationsDir: oldMigrations(root) });
    const now = Date.UTC(2026, 10, 29, 9);
    const at = new Date(now).toISOString();
    old.$client
      .prepare(
        `insert into claude_sessions (session_id, project_id, repo, started_at, last_heartbeat_at, is_testing, turns_since_diary, created_at, updated_at)
         values ('old-1', null, 'example/spot', ?, ?, 0, 0, ?, ?)`,
      )
      .run(at, at, at, at);
    old.$client.close();

    const db = openDb({ file });
    const d = new Domain({ db, filesDir: root, now: () => now, timeZone: 'Europe/Rome' });
    expect(d.sessions.row('old-1')?.inTurn).toBe(false);
    d.sessions.promptSubmit('old-1', { remote: 'git@github.com:example/spot.git' });
    expect(d.sessions.row('old-1')?.inTurn).toBe(true);
    d.hooks.stop('old-1', false, {});
    expect(d.sessions.row('old-1')?.inTurn).toBe(false);
    db.$client.close();
  });
});

describe('verify D9: findings (spec gap, see report)', () => {
  it('FINDING: auto-compact mid-turn (SessionStart source "compact") keeps the turn working', () => {
    const s = setup();
    s.d.hooks.sessionStart('a', git());
    s.d.sessions.promptSubmit('a', git());
    // Claude Code compacts the context during a long turn and fires SessionStart
    // with source "compact"; Claude then goes on with the same turn (fixed in D80).
    s.d.hooks.sessionStart('a', git(), 'compact');
    expect(s.state()).toBe('claude_working');
    // A resume (or clear/startup) still ends it.
    s.d.hooks.sessionStart('a', git(), 'resume');
    expect(s.state()).not.toBe('claude_working');
  });
});
