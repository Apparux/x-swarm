import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { appendEvent, openBoardDb } from '../src/db/board.ts';
import { createTranscriptWriter, readMemberTranscript } from '../src/drivers/transcript.ts';
import { initSwarm } from '../src/orchestrator/runner.ts';
import { readTranscriptView } from '../src/sidecar/snapshot.ts';
import { initRepo } from './helpers.ts';

test('transcript writer parses driver streams, redacts secrets, paginates, and shields blind drafts', async () => {
  const repo = realpathSync(mkdtempSync('/tmp/x-swarm-transcript-'));
  try {
    await initRepo(repo);
    const rt = join(repo, '.x-swarm/runtime/worker_a');
    const tw = createTranscriptWriter(rt, 'sw1', 'run1');
    tw.writeLine('codex', JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
    tw.writeLine('codex', JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Plan carefully sk-secret1234567890' } }));
    tw.writeLine('claude', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { path: 'a.ts' } }] } }));
    tw.writeLine('agy', JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool', tool_info: { name: 'edit_file', parameters: { Path: 'b.ts' } } } }));
    tw.writeFinal('assistant', 'Done all tasks Bearer supersecret999', 'Final');

    const tail = readMemberTranscript(repo, 'sw1', 'worker_a', { tail: true, limit: 3 });
    assert.equal(tail.total, 5);
    assert.equal(tail.entries.length, 3);
    assert.equal(tail.has_more, true);

    const earlier = readMemberTranscript(repo, 'sw1', 'worker_a', { beforeIndex: tail.entries[0].idx, limit: 10 });
    assert.equal(earlier.entries.length, 2);
    assert.ok(!earlier.entries[1].text.includes('sk-secret1234567890'));
    assert.ok(!tail.entries[2].text.includes('supersecret999'));

    const thinkingOnly = readMemberTranscript(repo, 'sw1', 'worker_a', { kind: 'thinking' });
    assert.equal(thinkingOnly.entries.length, 1);

    // Blind writer must never record secret draft text.
    const blindRt = join(repo, '.x-swarm/runtime/worker_b');
    const bw = createTranscriptWriter(blindRt, 'sw1', 'run2', { blind: true });
    bw.writeFinal('assistant', 'SUPER SECRET BLIND DESIGN');
    const blindRead = readMemberTranscript(repo, 'sw1', 'worker_b');
    assert.equal(blindRead.entries.length, 1);
    assert.ok(!blindRead.entries[0].text.includes('SUPER SECRET BLIND DESIGN'));

    // Sidecar readTranscriptView redacts locked blind drafts at DB level as well.
    const db = openBoardDb(join(repo, '.x-swarm/board.db'));
    const swarmId = await initSwarm(db, repo, 'blind transcript', { dynamic: true });
    appendEvent({ db, swarmId, callerId: 'worker_a' }, 'blind_draft', { content: 'hidden draft' }, { blind_group: 'g1', stage: 'DESIGN_BLIND' });
    db.close();
    const view = readTranscriptView({ roots: [repo], swarmId }, new URLSearchParams({ member_id: 'worker_a' }));
    assert.equal(view.blind_redacted, true);
    assert.match(view.entries[0].text, /盲思/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
