// The seasons a league can be made for. 'custom' is not here: its cast is typed in by the commissioner.
'use strict';
const SEASONS = { s51: require('./season51') };
module.exports = {
  getSeason: id => SEASONS[id] || null,
  listSeasons: () => Object.values(SEASONS).map(s => ({ id: s.id, name: s.name, note: s.note, cast: s.cast.length, episodes: Object.keys(s.episodes).length })),
};
