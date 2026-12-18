import { describe, expect, it } from 'vitest';
import { FREE_SESSION_NAME_MAX_SUFFIX, listingHoldsSessionName, nextFreeSessionName, sessionNameCandidates } from '../src/sessionNameParts';
import { freeSessionNameCommand } from '../src/projectCommands';
import { createdSessionName, sessionRowToSummary } from '../src/sessionRowSummary';

const FOLDER = '/home/u/git/bots-management';
const OTHER = '/home/u/git/other';

/** An aplexer listing row: named by its tag, filed under its workspace. */
function aplexer(tag: string, path = FOLDER) {
  return { name: tag, tag, path, workspace: path };
}
/** A tmux listing row: one host-wide name, no workspace. */
function tmux(name: string) {
  return { name, tag: null, path: FOLDER, workspace: null };
}

describe('sessionNameCandidates', () => {
  it('visits the base, then -2, -3…, and stops at the ceiling', () => {
    const names = sessionNameCandidates('foo');
    expect(names.slice(0, 4)).toEqual(['foo', 'foo-2', 'foo-3', 'foo-4']);
    expect(names).toHaveLength(FREE_SESSION_NAME_MAX_SUFFIX);
    expect(names.at(-1)).toBe(`foo-${FREE_SESSION_NAME_MAX_SUFFIX}`);
  });

  it('is the walk the remote command runs, ceiling included', () => {
    // The remote walk and this one must stop in the same place, or a caller
    // that walks locally would hand back a name the host would have refused.
    expect(freeSessionNameCommand('foo')).toContain(`-gt ${FREE_SESSION_NAME_MAX_SUFFIX} `);
    expect(freeSessionNameCommand('foo')).toContain("__ps_n='foo'");
  });
});

describe('nextFreeSessionName', () => {
  it('returns the base when nothing holds it', () => {
    expect(nextFreeSessionName('foo', () => false)).toBe('foo');
  });

  it('walks past every held name to the first free one', () => {
    expect(nextFreeSessionName('foo', (candidate) => candidate === 'foo' || candidate === 'foo-2')).toBe('foo-3');
    // A gap is not a stop: the walk takes the SMALLEST free name.
    expect(nextFreeSessionName('foo', (candidate) => candidate === 'foo-2')).toBe('foo');
  });

  it('is null when every candidate is held', () => {
    expect(nextFreeSessionName('foo', () => true)).toBeNull();
  });
});

describe('listingHoldsSessionName', () => {
  it('an aplexer tag blocks a create in its own folder', () => {
    const rows = [aplexer('git-bots-management')];
    expect(listingHoldsSessionName(rows, 'git-bots-management', FOLDER)).toBe(true);
    expect(listingHoldsSessionName(rows, 'git-bots-management-2', FOLDER)).toBe(false);
  });

  it('the same tag under another folder is not the pair this create lands on', () => {
    const rows = [aplexer('git-bots-management', OTHER)];
    expect(listingHoldsSessionName(rows, 'git-bots-management', FOLDER)).toBe(false);
    expect(listingHoldsSessionName(rows, 'git-bots-management', OTHER)).toBe(true);
  });

  it('matches the row by its path or by its workspace', () => {
    const byWorkspaceOnly = { name: 'x', tag: 'git-bots-management', path: null, workspace: FOLDER };
    expect(listingHoldsSessionName([byWorkspaceOnly], 'git-bots-management', FOLDER)).toBe(true);
  });

  it('a tmux name blocks everywhere', () => {
    const rows = [tmux('git-bots-management')];
    expect(listingHoldsSessionName(rows, 'git-bots-management', FOLDER)).toBe(true);
    expect(listingHoldsSessionName(rows, 'git-bots-management', OTHER)).toBe(true);
  });

  it('a null folder (rows already narrowed to one folder) lets any tag match', () => {
    const rows = [aplexer('git-bots-management', OTHER)];
    expect(listingHoldsSessionName(rows, 'git-bots-management', null)).toBe(true);
    expect(listingHoldsSessionName(rows, 'git-bots-management')).toBe(true);
  });

  it('nothing is held on an empty listing', () => {
    expect(listingHoldsSessionName([], 'git-bots-management', FOLDER)).toBe(false);
  });
});

describe('createdSessionName', () => {
  it('files an aplexer create under its tag, the name the listing uses', () => {
    expect(createdSessionName({ name: 'bots-management:git-bots-management', id: 'id-1' })).toBe('git-bots-management');
  });

  it('agrees with the listing about the same session', () => {
    // The start result and the listing row are one session; a client files the
    // first optimistically and the second a few seconds later, and they have
    // to be the same row or the bar shows the session twice.
    const row = {
      name: 'bots-management:git-bots-management', id: 'id-1', workspace: FOLDER, tag: 'git-bots-management',
      engine: null, profile: null, agent: null, agentState: null, agentStateSource: null,
      attached: false, createdEpoch: 1, activityEpoch: 1,
    };
    expect(createdSessionName({ name: row.name, id: row.id })).toBe(sessionRowToSummary(row).name);
  });

  it('leaves a display name with no workspace prefix, and a create with no id, alone', () => {
    expect(createdSessionName({ name: 'main', id: 'id-1' })).toBe('main');
    expect(createdSessionName({ name: 'ws:tag', id: null })).toBe('ws:tag');
  });
});
