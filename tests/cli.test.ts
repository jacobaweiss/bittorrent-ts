import { getWelcomeMessage } from '../src/cli';

describe('cli smoke test', () => {
  it('returns the ready message', () => {
    expect(getWelcomeMessage()).toBe('bittorrent-ts CLI ready');
  });
});
