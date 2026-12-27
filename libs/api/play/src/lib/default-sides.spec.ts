import { PlayRole } from '@bge/database';
import { defaultSides } from './default-sides';

describe('defaultSides (#666)', () => {
  const sam = { name: 'Sam', role: PlayRole.Player };
  const alex = { name: 'Alex', role: PlayRole.Player };
  const kim = { name: 'Kim', role: PlayRole.Player };
  const master = { name: 'Robin', role: PlayRole.GameMaster };
  const spectator = { name: 'Jo', role: PlayRole.Spectator };

  it('gives each person who played a side of their own, in the order given', () => {
    expect(defaultSides([sam, alex, kim])).toEqual([[sam], [alex], [kim]]);
  });

  it('leaves a game master and a spectator off every side', () => {
    expect(defaultSides([master, sam, spectator, alex])).toEqual([[sam], [alex]]);
  });

  it('gives a play nobody played no sides', () => {
    expect(defaultSides([master, spectator])).toEqual([]);
    expect(defaultSides([])).toEqual([]);
  });
});
