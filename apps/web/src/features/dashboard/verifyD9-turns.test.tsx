// @vitest-environment happy-dom
// Independent verification D9 (D79): waiting sessions in the queue, phone block and overview.
// Invented sessions and projects.
import type { ClaudeQueueView, LiveSessionView, QueueItemView } from '@heph/schema';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { en } from '../../i18n/en.js';
import { it as itMsgs } from '../../i18n/it.js';
import { detail, phase, renderApp, summary, task } from '../../test/render.js';
import { Overview } from '../project/Overview.js';
import { ClaudeQueue, queueCounts } from './ClaudeQueue.js';
import { MobileDashboard } from './MobileDashboard.js';

const item = (id: string, over: Partial<QueueItemView> = {}): QueueItemView => ({
  sessionId: id,
  projectId: 1,
  projectSlug: 'banco',
  projectName: 'Banco da lavoro',
  state: 'working',
  startedAt: '2026-11-27T08:00:00.000Z',
  endedAt: null,
  lastEntry: null,
  ...over,
});
const ended = (id: string) =>
  item(id, {
    state: 'ended',
    endedAt: '2026-11-27T07:00:00.000Z',
    lastEntry: { body: `Nota ${id}`, occurredAt: '2026-11-27T07:00:00.000Z' },
  });
const live = (id: string, over: Partial<LiveSessionView> = {}): LiveSessionView => ({
  sessionId: id,
  repo: 'example/banco',
  startedAt: '2026-11-27T08:00:00.000Z',
  lastHeartbeatAt: '2026-11-27T08:05:00.000Z',
  isTesting: false,
  testingSince: null,
  inTurn: false,
  ...over,
});

const server = setupServer(
  http.get('/api/claude-queue', () => HttpResponse.json({ running: [], ended: [] })),
  http.get('/api/proposals', () => HttpResponse.json([])),
  http.get('/api/projects/:ref/diary', () => HttpResponse.json([])),
  http.get('/api/projects/:ref', () => HttpResponse.json(detail([]))),
  http.get('/api/projects', () => HttpResponse.json([])),
);
beforeAll(() => server.listen());
beforeEach(() => localStorage.clear());
afterEach(() => {
  server.resetHandlers();
  cleanup();
});
afterAll(() => server.close());

const serve = (q: ClaudeQueueView) =>
  server.use(http.get('/api/claude-queue', () => HttpResponse.json(q)));

describe('D9 queueCounts', () => {
  it('testing counts as at work; waiting apart; ended apart', () => {
    expect(
      queueCounts({
        running: [item('a'), item('b', { state: 'testing' }), item('c', { state: 'waiting' })],
        ended: [ended('d')],
      }),
    ).toEqual({ working: 2, waiting: 1, ended: 1 });
  });

  it('i18n: both languages have the waiting texts with the same placeholders', () => {
    for (const m of [en, itMsgs] as Record<string, string>[]) {
      expect(m['queue.state.waiting']).toBeTruthy();
      expect(m['queue.countsWaiting']).toContain('{running}');
      expect(m['queue.countsWaiting']).toContain('{waiting}');
      expect(m['queue.countsWaiting']).toContain('{ended}');
    }
  });
});

describe('D9 ClaudeQueue box', () => {
  it('mixed: live dot for the working one, counts with waiting, waiting row grey after', async () => {
    serve({
      running: [
        item('w', { projectName: 'Radio' }),
        item('z', { state: 'waiting', projectName: 'Mattinale' }),
      ],
      ended: [ended('e')],
    });
    renderApp(<ClaudeQueue />);
    const box = await screen.findByRole('complementary', { name: 'Coda di Claude' });
    expect(within(box).getByText('1 in corso · 1 in attesa · 1 oggi')).toBeTruthy();
    expect(box.querySelector('.dot-live')).not.toBeNull();
    const rows = within(box).getAllByRole('listitem');
    expect(rows.map((r) => r.className.split(' ').at(-1))).toEqual([
      'claude-queue-working',
      'claude-queue-waiting',
      'claude-queue-ended',
    ]);
    expect(within(rows[1] as HTMLElement).getByText('in attesa')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('al lavoro')).toBeTruthy();
  });

  it('no waiting session: the old counts text', async () => {
    serve({ running: [item('w')], ended: [] });
    renderApp(<ClaudeQueue />);
    const box = await screen.findByRole('complementary', { name: 'Coda di Claude' });
    expect(within(box).getByText('1 in corso · 0 oggi')).toBeTruthy();
  });

  it('only a testing session: live dot shown', async () => {
    serve({ running: [item('t', { state: 'testing' })], ended: [] });
    renderApp(<ClaudeQueue />);
    const box = await screen.findByRole('complementary', { name: 'Coda di Claude' });
    expect(box.querySelector('.dot-live')).not.toBeNull();
    expect(within(box).getByText('esegue test')).toBeTruthy();
  });
});

describe('D9 phone block', () => {
  it('only waiting: shown, no live dot, waiting counts', async () => {
    serve({ running: [item('z', { state: 'waiting' })], ended: [] });
    renderApp(<MobileDashboard projects={[summary()]} />);
    const block = await screen.findByRole('region', { name: 'Coda di Claude' });
    expect(block.querySelector('.dot-live')).toBeNull();
    expect(within(block).getByText(/0 in corso · 1 in attesa · 0 oggi/)).toBeTruthy();
    const row = within(block).getByRole('listitem');
    expect(row.className).toContain('claude-queue-waiting');
  });

  it('working + waiting: live dot shown', async () => {
    serve({ running: [item('w'), item('z', { state: 'waiting' })], ended: [] });
    renderApp(<MobileDashboard projects={[summary()]} />);
    const block = await screen.findByRole('region', { name: 'Coda di Claude' });
    await waitFor(() => expect(block.querySelector('.dot-live')).not.toBeNull());
  });
});

const roadmap = () => [phase(10, 0, [task(1, 10, 0, { title: 'Schema' })])];

describe('D9 project overview', () => {
  it('only a waiting session: no banner, path not in the AI tone', () => {
    const { container } = renderApp(
      <Overview p={detail(roadmap(), { liveSessions: [live('a')] })} />,
    );
    expect(screen.queryByText(/Claude sta lavorando/)).toBeNull();
    expect(screen.queryByText(/Claude sta eseguendo i test/)).toBeNull();
    expect(container.querySelector('.here-ai')).toBeNull();
  });

  it('a working session after a waiting one: banner with the working session', () => {
    const { container } = renderApp(
      <Overview
        p={detail(roadmap(), {
          liveSessions: [live('a'), live('b', { inTurn: true })],
        })}
      />,
    );
    expect(screen.getByText(/Claude sta lavorando/)).toBeTruthy();
    expect(container.querySelector('.here-ai')).not.toBeNull();
  });

  it('a testing session wins over a working one', () => {
    renderApp(
      <Overview
        p={detail(roadmap(), {
          liveSessions: [
            live('a', { inTurn: true }),
            live('b', { isTesting: true, testingSince: '2026-11-27T08:04:00.000Z' }),
          ],
        })}
      />,
    );
    expect(screen.getByText(/Claude sta eseguendo i test/)).toBeTruthy();
    expect(screen.queryByText(/Claude sta lavorando/)).toBeNull();
  });
});
