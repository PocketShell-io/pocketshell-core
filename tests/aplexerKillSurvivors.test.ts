import { describe, expect, it } from 'vitest';
import { killSurvivorSentence } from '../src/aplexer';
import { parseAplexerKillSurvivors, parseAplexerWarnings } from '../src/aplexerParsers';

const KILL_JSON = JSON.stringify({
  id: '0c3e2945-dd14-497c-83c1-936d2c8ad553',
  signal: 9,
  record_removed: true,
  survivors: [
    { pid: 370878, uid: 1001, command: 'dirmngr --homedir /home/gha-runner/.gnupg --daemon' },
    { pid: 370923, uid: null, command: null },
  ],
});

describe('parseAplexerKillSurvivors', () => {
  it('parses the survivor rows from a kill --json answer', () => {
    const rows = parseAplexerKillSurvivors(KILL_JSON);
    expect(rows).toEqual([
      { pid: 370878, uid: 1001, command: 'dirmngr --homedir /home/gha-runner/.gnupg --daemon' },
      { pid: 370923, uid: null, command: null },
    ]);
  });

  it('reads an old host — no survivors field — as an ordinary contained kill', () => {
    expect(parseAplexerKillSurvivors(JSON.stringify({ id: 'x', signal: 9, record_removed: true }))).toEqual([]);
  });

  it('treats unparseable output as no survivors, never as a failure', () => {
    expect(parseAplexerKillSurvivors('')).toEqual([]);
    expect(parseAplexerKillSurvivors('a: killed session x')).toEqual([]);
    expect(parseAplexerKillSurvivors('[]')).toEqual([]);
  });

  it('drops rows that fail validation individually', () => {
    const rows = parseAplexerKillSurvivors(
      JSON.stringify({
        survivors: [{ pid: 1 }, 'junk', null, { uid: 5 }, { pid: Number.NaN }, { pid: 7 }],
      }),
    );
    expect(rows.map((r) => r.pid)).toEqual([1, 7]);
    expect(rows[0]).toEqual({ pid: 1, uid: null, command: null });
  });
});

describe('killSurvivorSentence', () => {
  it('stays null for the fully contained kill', () => {
    expect(killSurvivorSentence([])).toBeNull();
  });

  it('names one survivor with its command', () => {
    const sentence = killSurvivorSentence([
      { pid: 370878, uid: 1001, command: 'dirmngr --homedir /home/gha-runner/.gnupg' },
    ]);
    expect(sentence).toContain('1 process(es)');
    expect(sentence).toContain('pid 370878 (dirmngr --homedir /home/gha-runner/.gnupg)');
  });

  it('joins several survivors into one sentence', () => {
    const sentence = killSurvivorSentence([
      { pid: 1, uid: null, command: null },
      { pid: 2, uid: null, command: null },
    ]);
    expect(sentence).toContain('pid 1, pid 2');
  });
});

describe('parseAplexerWarnings accepts foreign_processes', () => {
  it('keeps the foreign_processes kind alongside oom and crash', () => {
    const rows = parseAplexerWarnings(
      JSON.stringify([
        {
          session: '11111111-1111-1111-1111-111111111111',
          workspace: '/ws',
          tag: 'leaky',
          engine: 'claude',
          kind: 'foreign_processes',
          detail: '2 process(es) owned by another user …',
          created_at_ms: 1_000,
        },
        {
          session: '22222222-2222-2222-2222-222222222222',
          workspace: '/ws',
          tag: 'unknown-kind',
          engine: 'claude',
          kind: 'brand_new_kind',
          detail: '',
          created_at_ms: 2_000,
        },
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('foreign_processes');
    expect(rows[0]!.tag).toBe('leaky');
  });
});
