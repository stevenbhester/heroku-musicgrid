// Survivor 51 (CBS, aired 23 Sep to 16 Dec 2026): the cast and episodes 1 to 12, for replay leagues.
//
// Where this came from: recaps by Paramount+, TVLine, Gold Derby, Inside Survivor and TV Insider,
// read through search summaries in December 2026 (the pages themselves could not be opened).
// Boots, immunity and tribe changes agree across several outlets. Things to know:
//   - The finale (episode 13) is NOT here: its result could not be confirmed when this was written.
//     The commissioner enters it by hand, or add it below as episode 13 with finale/finalists/winner.
//   - Episode 9: Lewis left on a coin flip at tribal council, not a vote (how: 'twist').
//   - Episode 10: early recaps said Carter left holding an idol; later ones say he had already
//     passed it to Cristian. Nothing is scored for holding an idol either way.
//   - Rewards list the challenge winners only, not the guests they picked.
//   - "found" counts an idol or advantage for whoever ended up holding it that episode.
//   - Lewis started on Exile Island and joined Toka; he is listed as Toka from the start.
'use strict';

const cast = [
  ['aaliyah', 'Aaliyah Puglia', 24, 'Toka'], ['jelly', 'Angelica "Jelly" Loblack', 29, 'Toka'],
  ['brady', 'Brady Booker', 27, 'Toka'], ['kilby', 'Danny "Kilby" Kilby', 30, 'Toka'],
  ['devin', 'Devin Way', 33, 'Toka'], ['jenna', 'Jenna Doore', 30, 'Toka'],
  ['maggie', 'Maggie Nestor', 40, 'Toka'], ['mike', 'Mike Pinsky', 32, 'Toka'],
  ['patt', 'Patt Cannaday', 33, 'Toka'], ['thien-an', 'An "Thien An" Nguyen', 24, 'Toka'],
  ['lewis', 'Lewis Kelly', 28, 'Toka'],
  ['alexis', 'Alexis Levine', 34, 'Savu'], ['ana', 'Ana Sani', 34, 'Savu'],
  ['carter', 'Carter Krull', 24, 'Savu'], ['cristian', 'Cristian Chavez', 26, 'Savu'],
  ['eric', 'Eric Macksoud', 34, 'Savu'], ['kristin', 'Kristin Flickinger', 49, 'Savu'],
  ['linnea', 'Linnea Capobianco', 25, 'Savu'], ['ori', 'Ori Jean-Charles', 27, 'Savu'],
  ['rob', 'Rob Antonson', 40, 'Savu'], ['sharonda', 'Sharonda Cox', 34, 'Savu'],
].map(([id, full, age, tribe]) => ({
  id, full, age, tribe,
  // the name the show uses: the nickname in quotes when there is one, else the first name
  name: (full.match(/"([^"]+)"/) || [null, full.split(' ')[0]])[1],
}));

const swap4 = {};
for (const c of ['brady', 'carter', 'kristin', 'maggie', 'mike', 'thien-an']) swap4[c] = 'Toka';
for (const c of ['alexis', 'devin', 'jenna', 'jelly', 'ori']) swap4[c] = 'Savu';
for (const c of ['lewis', 'kilby', 'eric', 'linnea', 'sharonda', 'cristian']) swap4[c] = 'Dina';

const episodes = {
  1: { title: 'Permanent Uncertainty', air: '2026-09-23',
    out: [{ id: 'aaliyah', how: 'voted' }], tribeImmunity: ['Savu'],
    found: [{ id: 'rob', kind: 'idol' }], sitd: [{ id: 'aaliyah', safe: false }, { id: 'jenna', safe: false }] },
  2: { title: 'Weaponized Honesty', air: '2026-09-30',
    out: [{ id: 'ana', how: 'voted' }], tribeImmunity: ['Toka'],
    found: [{ id: 'jelly', kind: 'idol' }] },
  3: { title: "What I'm Smellin' Is Stinky", air: '2026-10-07',
    out: [{ id: 'rob', how: 'quit' }, { id: 'patt', how: 'voted' }], tribeImmunity: ['Savu'],
    tribes: { carter: 'Toka' },
    found: [{ id: 'devin', kind: 'adv' }, { id: 'maggie', kind: 'adv' }] },
  4: { title: "That's the Magic of Survivor", air: '2026-10-14',
    out: [{ id: 'jenna', how: 'voted' }], tribes: swap4, tribeImmunity: ['Dina', 'Toka'] },
  5: { title: 'Not Here to Get a Pedicure', air: '2026-10-21',
    out: [{ id: 'alexis', how: 'voted' }, { id: 'linnea', how: 'voted' }], tribeImmunity: ['Toka'],
    found: [{ id: 'maggie', kind: 'adv' }],
    played: [{ id: 'kilby', kind: 'adv' }, { id: 'lewis', kind: 'adv' }] },
  6: { title: 'I Love Crying', air: '2026-10-28',
    out: [{ id: 'ori', how: 'voted' }], tribeImmunity: ['Toka', 'Dina'],
    found: [{ id: 'kristin', kind: 'idol' }], sitd: [{ id: 'ori', safe: false }] },
  7: { title: 'The Girl at the Prom', air: '2026-11-04',
    out: [{ id: 'brady', how: 'voted' }], merge: true, mergeTribe: 'Tovuto', immunity: ['mike'] },
  8: { title: 'Load the Ark, Two by Two', air: '2026-11-11',
    out: [{ id: 'kristin', how: 'voted' }, { id: 'kilby', how: 'voted' }],
    immunity: ['lewis', 'sharonda'], reward: ['lewis', 'sharonda'],
    found: [{ id: 'cristian', kind: 'adv' }], played: [{ id: 'jelly', kind: 'idol' }],
    sitd: [{ id: 'cristian', safe: true }, { id: 'kristin', safe: false }] },
  9: { title: 'Wilder Than a Cat in a Bathtub', air: '2026-11-18',
    out: [{ id: 'lewis', how: 'twist' }], immunity: ['carter'],
    reward: ['lewis', 'mike', 'devin', 'thien-an', 'eric'] },
  10: { title: 'Sorting Hogs', air: '2026-11-25',
    out: [{ id: 'maggie', how: 'voted' }, { id: 'carter', how: 'voted' }],
    immunity: ['mike', 'cristian'], reward: ['mike'] },
  11: { title: 'My Fangs Feel a Little Sharp Today', air: '2026-12-02',
    out: [{ id: 'cristian', how: 'voted' }], immunity: ['sharonda'], reward: ['sharonda'],
    found: [{ id: 'sharonda', kind: 'adv' }],
    played: [{ id: 'sharonda', kind: 'adv' }, { id: 'jelly', kind: 'adv' }],
    sitd: [{ id: 'eric', safe: false }] },
  12: { title: 'My Time Is Up', air: '2026-12-09',
    out: [{ id: 'thien-an', how: 'voted' }], immunity: ['mike'], reward: ['jelly'] },
};

module.exports = {
  id: 's51', name: 'Survivor 51',
  note: 'Replay of episodes 1 to 12. The commissioner enters the finale.',
  tribes: { Toka: '#e0b12a', Savu: '#9a5bd0', Dina: '#d6452f', Tovuto: '#2f6fe0' },
  cast, episodes,
};
