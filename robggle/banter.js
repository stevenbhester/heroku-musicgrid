// Speech bubbles for good/bad winners and losers. {me}, {winner}, {loser}, {pts}, {word}, {margin}, {other} get filled in.
const LINES = {
  goodWinner: [
    'GG everyone. {loser}, that last stretch was scary.',
    'Honestly lucky board. Rematch?',
    "{other}, I saw that {word}. You're getting dangerous.",
    "I'll take it, but I'm buying the next round of snacks.",
    'Great game! The tiles were kind to me today.',
    'That was close. Well played, all of you.',
    'Couldn\'t have done it without everyone else being so polite about it.',
  ],
  badWinner: [
    '{pts} points. Write it down. Frame it.',
    'Was that a game or a tutorial? Because I was teaching.',
    "{loser}, don't worry, words are hard.",
    'I would say good game, but I only saw one.',
    'Another one for the trophy shelf. It is getting crowded.',
    '{word}. Look it up. Actually, you can\'t, I found it.',
    'I could do this with my eyes closed. Maybe next round I will.',
    'Please clap.',
  ],
  goodLoser: [
    'GG {winner}, you earned that one.',
    'I\'ll get you next round. Probably. Maybe.',
    'Fun board! {winner} was just faster.',
    'Respect, {winner}. That was a clinic.',
    'I had fun, and that is what matters. Right? Right.',
    'Close one! Run it back.',
  ],
  badLoser: [
    'The board was rigged and I have questions.',
    '{rejected} was absolutely a word. I demand a recount.',
    'My phone was lagging. That is the official statement.',
    '{winner} clearly practiced. Who practices?',
    'I was letting everyone win. As a gift.',
    'I lost by {margin}. That is basically a tie. I\'m calling it a tie.',
    'I\'m not mad. I\'m just going to sit over here. Quietly.',
    'The sun was in my eyes. Indoors. Yes.',
  ],
  // Holding the button: the same four moods, way over the top. The "At" lists are aimed at one player.
  saltyWinner: [
    'BOW. ALL OF YOU. {pts} POINTS. I AM THE DICTIONARY NOW.',
    "I didn't win, I CONQUERED. Somebody alert the newspapers. And the history books.",
    '{pts} points! Carve it into a mountain! Name a holiday after me!',
    "I'd like to thank myself, my thumbs, and absolutely NONE of you.",
    'That was not a game. That was a nature documentary, and I was the lion.',
    'Scientists will study this round for CENTURIES. {word}. I said {word}!',
    'Hang my phone in a museum. It has seen greatness.',
    'Is it lonely up here at the top? YES. Do I care? NOT EVEN A LITTLE.',
  ],
  saltyWinnerAt: [
    '{target}. Look at me. LOOK AT ME. {pts} points. Say it back.',
    '{target}, I beat you so badly your grandchildren will feel it.',
    "Somebody get {target} a juice box and a nap. It's been a hard day of losing.",
    '{target}, I want you to remember this moment every time you see the letter E.',
    'I found {word} while {target} was still looking for the board.',
    '{target}, frame this scoreboard. Hang it over your bed. Weep at it nightly.',
    'Breaking news: {target} flattened by {pts} points. Witnesses say it was not close.',
    '{target}, I would say good game, but I respect you too much to lie. Barely.',
  ],
  saltyLoser: [
    'THIS GAME IS RIGGED. THE BOARD IS RIGGED. THE ALPHABET IS RIGGED.',
    'I DEMAND A RECOUNT, A REMATCH AND A FORMAL APOLOGY. IN WRITING.',
    "I'm not crying, YOU'RE crying. Okay, I'm crying. Lost by {margin}. UNFAIR.",
    "My thumbs were sabotaged. I'm calling a lawyer. I'm calling TWO lawyers.",
    '{rejected} IS A WORD. I WILL DIE ON THIS HILL. BURY ME WITH A DICTIONARY.',
    "Fine. FINE. Enjoy your little victory. I'll be in the car.",
    "I'm flipping the table. It's a phone. I'm flipping the phone.",
    'I have never been so insulted by a pile of letters in my LIFE.',
  ],
  saltyLoserAt: [
    "{target}, I KNOW you cheated. I can't prove it. But I KNOW.",
    '{target}, enjoy it while it lasts. I am coming for you. I do not sleep.',
    "I'm telling Nana on {target}.",
    '{target} got LUCKY. A blindfolded raccoon would have scored the same.',
    '{target}, this is not over. This will NEVER be over. See you at Thanksgiving.',
    "Everyone look at {target}. That's the face of someone who peeked.",
    '{target}, I hope every word you find next round is three letters long. FOREVER.',
    "I'd shake {target}'s hand, but mine are busy writing a strongly worded letter.",
  ],
  gushWinner: [
    'I LOVE ALL OF YOU SO MUCH. This win belongs to the whole family. Group hug. NOW.',
    'You are all winners in my heart, which is currently EXPLODING with joy.',
    "Honestly, you were ALL incredible. I'm tearing up. Someone hold my phone.",
    "Best. Family. EVER. I'd share my {pts} points with every single one of you.",
    'That was the most beautiful round of my life, and you all made it possible.',
    "I don't deserve this win OR this family. I'm keeping both. THANK YOU.",
  ],
  gushWinnerAt: [
    '{target}, you were MAGNIFICENT. I only won because you inspired me.',
    '{target} is a national treasure and I will not be taking questions.',
    'Everyone stop and appreciate {target}. A legend. A poet. A friend.',
    "{target}, that round was ART. I'm commissioning a statue of you.",
    "I'm naming my next word after {target}. It will be the best word.",
    '{target}, playing against you is the greatest honor of my entire week. MONTH. LIFE.',
  ],
  gushLoser: [
    'THAT WAS THE GREATEST GAME EVER PLAYED AND I AM HONORED TO HAVE LOST IT.',
    "I have never been so happy to lose. You're all geniuses. GENIUSES!",
    "{winner} deserves a parade. A PARADE! With floats! I'll bake the cake.",
    'Losing to this family is better than winning anywhere else on Earth.',
    "Standing ovation for everyone. I'm standing. I'm clapping. I'm weeping.",
    'Somebody frame this scoreboard. I want to remember how wonderful you all are.',
  ],
  gushLoserAt: [
    '{target}, you are the smartest, kindest, most dazzling player alive.',
    "{target}, I'd lose to you a THOUSAND times and thank you for every one.",
    'Somebody give {target} a trophy, a crown and a snack. THE GOOD SNACK.',
    '{target}, watching you play was like watching a sunrise. With spelling.',
    "I'm starting a {target} fan club. I'm the president. Meetings are daily.",
    '{target}, teach me. I will carry your dictionary. I will fetch your snacks.',
  ],
  // Tapping one of your words after the round.
  bragSolo: [
    'Only I found {word}. Just saying.',
    '{word}. Nobody else. Let that sink in.',
    '{word}: {pts} points, all mine. Feel free to admire it.',
    'Did anyone else see {word}? No? Interesting.',
    "I'll be signing autographs for {word} later.",
    '{word}. {len} letters of pure genius.',
    'Some people find words. I find {word}.',
    '{word}. Look it up. Oh wait, you never found it.',
  ],
  bragSome: [
    '{other}, how did you miss {word}? It was RIGHT THERE.',
    '{word}. Some of us have eyes, {other}.',
    'Hey {other}, {word}. Write that down.',
    '{word}! {other} is still looking for it.',
    'Not to brag, but {word}. Okay, to brag.',
    '{other}, I found {word}. Thoughts and prayers.',
  ],
  bragAll: [
    'Everyone got {word}, but I got it with style.',
    'Sure, everybody found {word}. I found it better.',
    '{word} is mine. I just let the rest of you borrow it.',
    'We all found {word}, but I want it noted that I loved it the most.',
    '{word}. Classic me.',
  ],
  bragTeam: [
    "Team, I'd like to point out that {word} was me.",
    '{word}! You are welcome, team.',
    'Put {word} on my highlight reel.',
    'Not to brag, but {word}. Okay, a little brag.',
    '{word}. Somebody frame that one.',
  ],
};

function line(kind, ctx) {
  const pool = LINES[kind] || LINES.goodLoser;
  // Skip lines that need something we don't have (no rejected word, nobody who missed it, ...).
  const usable = pool.filter(t => [...t.matchAll(/\{(\w+)\}/g)].every(([, k]) => ctx[k] != null && ctx[k] !== ''));
  const t = usable[Math.floor(Math.random() * usable.length)] || pool[0];
  return t.replace(/\{(\w+)\}/g, (_, k) => (ctx[k] != null ? String(ctx[k]) : ''));
}

module.exports = { line };
