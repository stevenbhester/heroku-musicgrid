// Edit freely: inside jokes make this game better.
// Every mode draws three parts in slots called head / body / legs internally; the labels below are what people see.
const MODES = {
  fighters: {
    stem: 'Who wins at…',
    hints: {
      head: ['a head that just read the group chat', 'a head with far too many teeth', 'the head of a regional manager', 'a head that is mostly forehead', 'a vegetable with regrets', 'a head that smells something', 'a bird, but wrong', 'a haunted sandwich', 'a horse from memory', 'somebody’s aunt'],
      body: ['a body with the wrong number of arms', 'a torso made of food', 'dressed for a wedding', 'extremely buff, for no reason', 'a body that is also furniture', 'holding two terrible weapons', 'business casual', 'a vending machine with arms', 'a body full of bees', 'noodle arms, huge hands'],
      legs: ['legs that should not bend that way', 'the fanciest shoes imaginable', 'legs for running from the law', 'just one very good leg', 'a wheel situation', 'the tiniest shorts', 'too many knees', 'legs of a sea creature', 'legs that only dance', 'socks and sandals']
    },
    names: ['Gravy Dennis', 'The Moist Baron', 'Linda, Unleashed', 'Sir Leaks-a-Lot', 'Kevin 2', 'Big Soup', 'Doctor Ankles', 'Business Goblin', 'Crispy Pam', 'Uncle Voltage', 'Lord Cargo Shorts', 'Just Craig', 'The Unpaid Intern', 'Baby Steve', 'Elbow Jones', 'Tax Wizard', 'Old Wet Gary', 'Professor Thighs'],
    questions: ['a threesome with two mimes', 'hiding a boner during a job interview', 'passing a surprise drug test', 'sneaking edibles into a funeral', 'dirty talk with an IRS agent', 'an orgy at Medieval Times', 'smuggling cocaine through IKEA', 'lying to a cop while extremely high', 'the walk of shame through a church picnic', 'seducing a sexy ghost', 'the most awkward foursome in history', 'a ketamine spelling bee', 'accidentally sexting their mom', 'surviving Burning Man on only mushrooms', 'strip poker against the Pope', 'explaining the bruises to HR', 'a bachelor party at Chuck E. Cheese', 'convincing the hotel it wasn’t them', 'running a meth lab out of a food truck', 'talking dirty in a fake British accent', 'running a feet OnlyFans', 'getting kicked out of a sex dungeon for being too weird', 'writing a breakup text on acid', 'a couples massage with their ex', 'tripping balls at a kid’s birthday party', 'hooking up in a Costco', 'a blackout-drunk national anthem', 'faking an orgasm in front of a lie detector', 'detox week at a cartel spa', 'a nude yoga class taught by their dad']
  },
  suspects: {
    stem: 'Who’s more likely to…',
    hints: {
      head: ['a terrible haircut', 'a hat with a story', 'a hairline in crisis', 'hair that defies physics', 'a forehead with a secret', 'royalty, sort of', 'just got out of bed', 'a wig, poorly attached'],
      body: ['eyes that have seen things', 'one eye is up to something', 'eyes of a substitute teacher', 'sunglasses indoors', 'way too many eyes', 'tired eyes, big dreams', 'eyes that are lying to you', 'eyebrows doing all the work'],
      legs: ['a mouth hiding snacks', 'a smug little mouth', 'a beard with ambitions', 'teeth, but too many', 'just said something awful', 'a mustache with a past', 'about to sneeze', 'a chin you could set a drink on']
    },
    names: ['Deborah', 'Big Mike', 'Aunt Cheryl', 'The Night Manager', 'Todd From Accounting', 'Pastor Greg', 'Brenda', 'Sheriff Noodle', 'Gary', 'Mystery Uncle', 'Doctor Pam', 'Little Kevin', 'Mrs. Hamburger', 'The Substitute', 'Coach Ron', 'Wanda'],
    questions: ['get arrested at a swingers’ party', 'sell feet pics to pay off a timeshare', 'have a sex dungeon in the garage', 'microdose at a PTA meeting', 'hook up with a mall Santa', 'take too much Viagra at a wedding', 'start a cult with an OnlyFans', 'get high and call their ex at 3am', 'keep cocaine in a Pez dispenser', 'have a body count in the triple digits', 'fake their death to get out of a threesome', 'moan their own name', 'get banned from a strip club for being too much', 'send nudes to the family group chat', 'grow weed in a dead man’s apartment', 'cheat on their spouse with a hologram', 'get a tramp stamp of their dealer’s face', 'join a nudist colony for the buffet', 'lick a toad to see what happens', 'end up on the news in only a sock']
  },
  rides: {
    stem: 'Which would you rather take…',
    hints: {
      head: ['the front of a race car', 'a nose made of animal', 'a front with a face', 'the pointy end', 'a bumper with attitude', 'the front of a parade float'],
      body: ['the middle of a party bus', 'where the passengers sit', 'a hot tub situation', 'an engine you shouldn’t touch', 'the comfy part', 'a cabin made of food'],
      legs: ['the back of a rocket', 'a trunk full of secrets', 'the back of a garbage truck', 'exhaust that is a mistake', 'a tail of some kind', 'the back of an ice cream van']
    },
    names: ['The Grandpa 3000', 'Soup Wagon', 'The Divorce Van', 'Turbo Nana', 'Honda Regret', 'The Lunchbox', 'Speed Biscuit', 'The Loaner', 'Pope Rider', 'The Vibe Machine', 'Mr. Wheels', 'Gas Hog GT', 'The Mortgage', 'Tiny Thunder'],
    questions: ['to an orgy', 'on a cocaine run to Miami', 'to court-mandated rehab', 'for a quickie in the Walmart parking lot', 'on a mushroom trip through the desert', 'to pick up from your dealer', 'to a swingers’ convention', 'on the drive of shame home', 'to your third DUI hearing', 'to rob a sperm bank', 'to Vegas with your boss’s wife', 'to a nude beach', 'through a drive-through while blackout drunk', 'to hide from the cartel', 'on a date with a hot stranger from Craigslist']
  },
  // Telephone (Telestrations-style): a secret prompt, then draw a part / guess / draw a part / guess... down the line.
  telephone: {
    stem: 'Who wins at…',
    hints: { head: [''], body: [''], legs: [''] },
    prompts: ['a vampire dentist', 'a nervous dragon', 'a cowboy made of soup', 'a baby wizard', 'a pirate on a diet', 'a haunted vending machine', 'a ninja grandma', 'a robot in love', 'a mermaid plumber', 'a werewolf at the gym', 'a shy volcano', 'an astronaut toddler', 'a goose lawyer', 'a sad clown on vacation', 'a knight afraid of horses', 'a giraffe chef', 'a sloth firefighter', 'a disco skeleton', 'a cactus with a secret', 'a bodybuilder snail', 'a ghost who sells timeshares', 'a hamster king', 'a zombie prom queen', 'an alien tourist', 'a magician who lost his rabbit', 'a pigeon detective', 'a medieval DJ', 'a lumberjack ballerina', 'a frog in a business suit', 'a cursed teddy bear',
      'a tooth fairy on strike', 'a bear who does taxes', 'a centaur at prom', 'a toaster with feelings', 'a snowman in July', 'a tiny sumo wrestler', 'a vampire at the beach', 'a raccoon in a tuxedo', 'a librarian dragon', 'a jellyfish cowboy',
      'a grandpa superhero', 'a mime stuck in traffic', 'a shark at the dentist', 'a pirate parrot with a podcast', 'a yeti on rollerblades', 'a mummy who just woke up', 'a goat news anchor', 'an octopus waiter', 'a sentient lasagna', 'a nervous lighthouse',
      'a unicorn bouncer', 'a fancy worm', 'a crab with a briefcase', 'a robot learning to cry', 'a lion with a bad haircut', 'a ghost who is scared of people', 'a penguin lifeguard', 'a wizard who forgot the spell', 'a dinosaur at a wedding', 'a moth in love with a lamp',
      'a gym teacher from space', 'a haunted hot dog', 'a flamingo bodybuilder', 'a sleepy witch', 'a knight made of cheese', 'a rich pigeon', 'a cat running for president', 'a spider who knits', 'a cowboy astronaut', 'a sad trombone player',
      'a dog in disguise', 'a pancake with abs', 'an angry cloud', 'a baby at a business meeting', 'a mermaid stuck on land', 'a skeleton with a sunburn', 'a viking on vacation', 'a hedgehog rock star', 'a squirrel spy', 'a shy ghost pirate',
      'a stoned wizard', 'a horny ghost', 'a stripper dinosaur', 'a unicorn on crack', 'a sexy Abraham Lincoln', 'a blackout-drunk mermaid', 'a bear on cocaine', 'a sexy mailbox', 'a priest at a rave', 'a nun on molly', 'a dominatrix grandma', 'a hungover angel', 'a goat on mushrooms', 'a robot on Viagra', 'a sexy tax auditor', 'a vampire with commitment issues', 'a cat who deals weed', 'a frat boy centaur', 'Santa fresh out of rehab', 'a stripper firefighter', 'a horny volcano', 'an influencer on ketamine', 'the Easter Bunny in prison', 'a hot dog with a dark past', 'a sexy toaster', 'a drag queen pirate', 'a cowboy with a foot fetish', 'a sugar daddy snail', 'Cupid after a bad divorce', 'a hippie on a three-day bender'],
    names: ['Mystery Meat'],
    questions: ['a threesome with two mimes', 'hiding a boner during a job interview', 'passing a surprise drug test', 'sneaking edibles into a funeral', 'dirty talk with an IRS agent', 'an orgy at Medieval Times', 'smuggling cocaine through IKEA', 'lying to a cop while extremely high', 'the walk of shame through a church picnic', 'seducing a sexy ghost', 'the most awkward foursome in history', 'a ketamine spelling bee', 'accidentally sexting their mom', 'surviving Burning Man on only mushrooms', 'strip poker against the Pope', 'explaining the bruises to HR', 'a bachelor party at Chuck E. Cheese', 'convincing the hotel it wasn’t them', 'running a meth lab out of a food truck', 'talking dirty in a fake British accent', 'running a feet OnlyFans', 'getting kicked out of a sex dungeon for being too weird', 'writing a breakup text on acid', 'a couples massage with their ex', 'tripping balls at a kid’s birthday party', 'hooking up in a Costco', 'a blackout-drunk national anthem', 'faking an orgasm in front of a lie detector', 'detox week at a cartel spa', 'a nude yoga class taught by their dad']
  },
  homes: {
    stem: 'Where would you rather…',
    hints: {
      head: ['a roof with a problem', 'a roof for a wizard', 'a very tall chimney', 'a roof made of food', 'a roof with a lookout', 'a roof that is also a hat'],
      body: ['the rooms where the magic happens', 'windows with someone watching', 'a house that is also an animal', 'a haunted middle floor', 'a mansion on a budget', 'a cozy little crime scene'],
      legs: ['the front door and yard', 'a moat', 'a yard with a terrible statue', 'a basement you never enter', 'a garage full of bad ideas', 'a pool of questionable liquid']
    },
    names: ['Cozy Crypt', 'The Money Pit', 'Bungalow of Doom', 'Fixer-Upper Supreme', 'Villa Mildew', 'The Starter Castle', 'Grandma’s Fortress', 'Unit 4B', 'Lakeview (No Lake)', 'The Situation', 'Château Pigeon', 'Murder Cottage'],
    questions: ['host an orgy', 'hide from the DEA', 'grow a weed empire', 'lose your virginity', 'sleep with your ex one last time', 'run an illegal sex club', 'detox from literally everything', 'throw a ketamine rave', 'hide your affair', 'film a very low-budget porno', 'host your own intervention', 'install a sex swing', 'spend a week on mushrooms', 'bury your drug dealer (he’s fine, it’s a prank)', 'have the loudest sex the neighbors ever heard']
  }
};
module.exports = {
  MODES,
  // Kokoro voices (tts/server.py). Others to try: am_puck, am_fenrir, am_adam, bm_lewis, bm_fable, af_heart, af_nicole.
  voices: { announcer: { voice: 'af_heart', speed: 1.05 }, red: { voice: 'am_puck', speed: 1.1 }, blue: { voice: 'af_bella', speed: 1.1 }, house: { voice: 'bm_george', speed: 0.95 } },
  throwables: ['🍅', '🌹', '🐟', '💩'],
  shouts: ['Look at it!', 'Obviously mine.', 'Mine is packing.', 'Trust me, I’m sober.', 'Mine has a plan.', 'Yours looks scared.', 'Daddy’s home.', 'Respect the craft.'],
  houseShouts: ['The House always wins.', 'Built by professionals.', 'I have been up all night. On something.', 'Resistance is pointless.', 'I made this in a lab. A meth lab.']
};
