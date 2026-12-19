'use strict';
// Junction's instance symbols: 30 small pixel drawings (16 x 16) from the Pixel Icons set. Each drawing is one letter per
// pixel from PALETTE, the set's exact colours, outline included: light from the top left, a 1px outline in #1b1420 around
// every shape, no soft shading.
// The tile adds a soft drop shadow under the drawing. To draw a new one, keep to PALETTE and the set's rules.
// Pure Node (zlib only), no Electron, so it is testable. The editor gets the drawings as ready-made PNGs (catalog()).
const zlib = require('zlib');
const { crc32 } = require('./png');

const GRID = 16;
/** Bump when the drawings change: instances with a saved symbol are drawn again on start (instanceicons.refreshArt). */
const ART_VERSION = 6;

/** Letter -> colour. '.' is see-through. */
const PALETTE = {
  'k': '#1b1420', // outline
  'W': '#fff8e8', // glint
  '1': '#c9ced8', // stone light, metal
  's': '#8f96a3', // stone
  '5': '#5b6170', // stone in shade
  'x': '#3a3f4f', // stone dark, mortar, dark bodies
  'z': '#272a38', // darkest (bomb)
  'L': '#dba064', // wood light
  'w': '#b07440', // wood
  'd': '#7a4a24', // wood dark, bark, seams
  'Y': '#ffe27a', // gold light, flame core
  'y': '#f2b230', // gold
  'h': '#c0761a', // gold dark
  'C': '#b9f6f2', // diamond light
  'c': '#4dd4d0', // diamond
  'q': '#1f8e9a', // diamond dark
  'G': '#9edb5c', // grass light
  'g': '#5fb043', // grass, leaves
  'v': '#357a32', // grass dark
  'M': '#c9f7a2', // slime light
  'm': '#8fe068', // slime
  'n': '#4ea23c', // slime dark
  'R': '#ff9a8a', // red light
  'r': '#e8484a', // red
  'e': '#a32638', // red dark
  'P': '#ffd0d6', // pink light
  'p': '#f7aab6', // pink
  'o': '#d6728c', // pink in shade
  'O': '#a8485e', // pink dark
  'V': '#d7a4f5', // purple light
  'u': '#9b57d8', // purple
  'U': '#5c2f99', // purple dark
  'B': '#9fd0ff', // blue light, glass
  'b': '#4f95ea', // blue
  'N': '#2c5cb6', // blue dark
  'F': '#ff9a2e', // fire
  'f': '#e8502a', // fire dark
};
const OUTLINE = PALETTE.k;

/** Same subjects and ids as before, so saved iconStyle choices keep working. */
const SYMBOLS = [
  { id: 'grass', name: 'Grass block', rows: [
    '.kkkkkkkkkkkkkk.',
    'kGGgGGGgGGGGgGGk',
    'kgGgggGgggGggGgk',
    'kgggvgggggggvggk',
    'kvgvvgvvgvvgvvvk',
    'kwvwwvwwvwwwvwdk',
    'kLwwwwwwwwLwwwdk',
    'kwwdwwLwwwwwdwdk',
    'kwwwwwwwdwwwwwdk',
    'kwLwwdwwwwwLwwdk',
    'kwwwwwwwwLwwwwdk',
    'kwdwwwLwwwwwdwdk',
    'kwwwwwwwdwwwwwdk',
    'kwwLwwwwwwwLwwdk',
    'kddddddddddddddk',
    '.kkkkkkkkkkkkkk.'] },
  { id: 'cobble', name: 'Cobblestone', rows: [
    '.kkkkkkkkkkkkkk.',
    'k111111x1111111k',
    'k1ssss5x1sssss5k',
    'ks5555xxs555555k',
    'kxxxxxxxxxxxxxxk',
    'k11x1111111x111k',
    'kssx1sssss5x1ssk',
    'k55xs555555xs55k',
    'kxxxxxxxxxxxxxxk',
    'k111111x1111111k',
    'k1ssss5x1sssss5k',
    'ks5555xxs555555k',
    'kxxxxxxxxxxxxxxk',
    'k11x1111111x111k',
    'k55xs555555xs55k',
    '.kkkkkkkkkkkkkk.'] },
  { id: 'log', name: 'Log', rows: [
    '.kkkkkkkkkkkkkk.',
    'kddwddddddwddddk',
    'kdLLLLLLLLLLLLdk',
    'kdLwwwwwwwwwwLdk',
    'kdLwLLLLLLLLwLdk',
    'kdLwLwwwwwwLwLdk',
    'kwLwLwLLLLwLwLdk',
    'kdLwLwLwwLwLwLdk',
    'kdLwLwLwwLwLwLdk',
    'kdLwLwLLLLwLwLdk',
    'kdLwLwwwwwwLwLdk',
    'kdLwLLLLLLLLwLdk',
    'kdLwwwwwwwwwwLdk',
    'kdLLLLLLLLLLLLdk',
    'kdddddddwddddddk',
    '.kkkkkkkkkkkkkk.'] },
  { id: 'planks', name: 'Planks', rows: [
    '.kkkkkkkkkkkkkk.',
    'kLLLLLLLLLdLLLLk',
    'kwwwwwwwwwdwwwwk',
    'kwwwwwwwwwdwwwwk',
    'kddddddddddddddk',
    'kLLLLdLLLLLLLLLk',
    'kwwwwdwwwwwwwwwk',
    'kwwwwdwwwwwwwwwk',
    'kddddddddddddddk',
    'kLLLLLLLLLdLLLLk',
    'kwwwwwwwwwdwwwwk',
    'kwwwwwwwwwdwwwwk',
    'kddddddddddddddk',
    'kLLLLdLLLLLLLLLk',
    'kwwwwdwwwwwwwwwk',
    '.kkkkkkkkkkkkkk.'] },
  { id: 'bomb', name: 'Bomb', rows: [
    '...........k....',
    '..........kYk...',
    '.........kYFYk..',
    '.........kwkYk..',
    '.......kkwk.k...',
    '......k555k.....',
    '....kkxxxxxkk...',
    '...kxxWWxxxxxk..',
    '..kxW1xxxxxxxxk.',
    '..kx1xxxxxxxxxk.',
    '..kxxxxxxxxxxxk.',
    '..kxxxxxxxxxzxk.',
    '..kxxxxxxxxzzxk.',
    '...kxxxxzzzxxk..',
    '....kkxxxxxkk...',
    '......kkkkk.....'] },
  { id: 'ore', name: 'Ore', rows: [
    '.kkkkkkkkkkkkkk.',
    'kss1ssss5ss1sssk',
    'ks1scCssssss5ssk',
    'kssccqss5sCcsssk',
    'ks5sqssssccqss5k',
    'ksssss1sssqssssk',
    'ksss5sssssss1ssk',
    'ks1ssCcsss5ssssk',
    'kssssccqss1Ccssk',
    'ks5sssqssssccqsk',
    'ksss1ssss5ssqssk',
    'ksCcssssssssss1k',
    'ksccqss5s1ssCcsk',
    'kssqsssssssscqsk',
    'k55555555555555k',
    '.kkkkkkkkkkkkkk.'] },
  { id: 'gem', name: 'Gem', rows: [
    '................',
    '................',
    '....kkkkkkkkk...',
    '...kCWCCCCccqk..',
    '..kCWCCCCCcccqk.',
    '.kCCCCCCcccccqqk',
    '.kCCCCCccccccqk.',
    '..kCCCCcccccqqk.',
    '...kCCCccccqqk..',
    '....kCCcccqqk...',
    '.....kCcccqk....',
    '......kccqk.....',
    '.......kqk......',
    '........k.......',
    '................',
    '................'] },
  { id: 'ingot', name: 'Gold bar', rows: [
    '................',
    '................',
    '................',
    '...kkkkkkkkkkk..',
    '..kWYYYYYYYYYhk.',
    '.kWYYYYYYYYYhhk.',
    'kWWWWWWWWWWhhhk.',
    'kWyyyyyyyyyhhhk.',
    'kyyyyyyyyyyhhhk.',
    'kyyyyyyyyyyhhk..',
    'kyyyyyyyyyyhk...',
    'khhhhhhhhhhk....',
    '.kkkkkkkkkk.....',
    '................',
    '................',
    '................'] },
  { id: 'sword', name: 'Sword', rows: [
    '..............k.',
    '.............kCk',
    '............kWCk',
    '...........kWCqk',
    '..........kWCqk.',
    '.........kWCqk..',
    '....k...kWCqk...',
    '...khk.kWCqk....',
    '....kykWCqk.....',
    '.....kYCqk......',
    '....kwkyk.......',
    '...kwdkkhk......',
    '.kkwdk..k.......',
    'kyydk...........',
    'khhk............',
    '.kk.............'] },
  { id: 'pickaxe', name: 'Pickaxe', rows: [
    '................',
    '...kkkkk........',
    '..kCCCCCk.......',
    '..kqqqcCCkk.....',
    '...kqqqqcCCk....',
    '....kkkqqcCCk...',
    '.......kLqcck...',
    '......kLwkqcck..',
    '.....kLwkkqqcck.',
    '....kLwk..kqcck.',
    '...kLwk...kqqck.',
    '..kLwk....kqqck.',
    '.kLwk......kqck.',
    'kwwk........kk..',
    'kdk.............',
    '.k..............'] },
  { id: 'axe', name: 'Axe', rows: [
    '.......kk.......',
    '......kCCkk.....',
    '.....kCccxxkk...',
    '....kCcccxxxwk..',
    '....kCcccqxxxk..',
    '....kCccqqxxk...',
    '.....kCqqxdk....',
    '......kqwdk.....',
    '......kLdk......',
    '.....kwdk.......',
    '....kLdk........',
    '...kwdk.........',
    '..kLdk..........',
    '.kwdk...........',
    'kLdk............',
    '.kk.............'] },
  { id: 'shovel', name: 'Shovel', rows: [
    '............kkk.',
    '...........kdLwk',
    '............kLdk',
    '...........kwdLk',
    '..........kLdkk.',
    '.........kwdk...',
    '........kLdk....',
    '...kkk.kwdk.....',
    '..k111kLdk......',
    '.k1W11sdk.......',
    'k1W111sk........',
    'k11115sk........',
    'k1115sk.........',
    '.k15sk..........',
    '..ksk...........',
    '...k............'] },
  { id: 'shield', name: 'Shield', rows: [
    '..kkkkkkkkkkkk..',
    '.k111111111111k.',
    '.k1BBBByNNNNNsk.',
    '.k1BBBByNNNNNsk.',
    '.k1BBBByNNNNNsk.',
    '.k1yyyyYyyyyysk.',
    '.k1NNNNyNNNNNsk.',
    '.k1NNNNyNNNNNsk.',
    '.ksNNNNyNNNNNsk.',
    '..ksNNNyNNNNsk..',
    '..ksNNNyNNNNsk..',
    '...ksNNyNNNsk...',
    '....ksNyNNsk....',
    '.....ksyNsk.....',
    '......kssk......',
    '.......kk.......'] },
  { id: 'apple', name: 'Apple', rows: [
    '........k.kk....',
    '.......kwkGvk...',
    '....kkkkwvvGk...',
    '...krrrkwkrrrk..',
    '..krRrrrrrrrrek.',
    '.krRWRrrrrrrreek',
    '.krRRrrrrrrrreek',
    '.krRrrrrrrrrreek',
    '.krrrrrrrrrrreek',
    '.krrrrrrrrrreeek',
    '.krrrrrrrrrreeek',
    '..krrrrrrrreeek.',
    '...krrrrreeeek..',
    '....kreekeeek...',
    '.....kkk.kkk....',
    '................'] },
  { id: 'heart', name: 'Heart', rows: [
    '................',
    '...kkkk..kkkk...',
    '..krrrrkkrrrrk..',
    '.krRRRrrrrrrrek.',
    'krRWRrrrrrrrreek',
    'krRRrrrrrrrrreek',
    'krrrrrrrrrrrreek',
    '.krrrrrrrrrreek.',
    '..krrrrrrrreek..',
    '...krrrrrreek...',
    '....krrrreek....',
    '.....krreek.....',
    '......krek......',
    '.......kk.......',
    '................',
    '................'] },
  { id: 'potion', name: 'Potion', rows: [
    '......kkkk......',
    '.....kwwwwk.....',
    '.....kddddk.....',
    '......kW1k......',
    '......kW1k......',
    '.....kW11Wk.....',
    '....kVVVVVVk....',
    '...kVWVVVVuuk...',
    '..kVWWVVVVVuuk..',
    '..kVWVVVVVVuuk..',
    '..kVVVVVVVVuuk..',
    '..kVVVVVVVuuUk..',
    '...kVVVVVuuUk...',
    '....kuuuuUUk....',
    '.....kkkkkk.....',
    '................'] },
  { id: 'torch', name: 'Torch', rows: [
    '.......kk.......',
    '......kFfk......',
    '.....kfYFfk.....',
    '.....kFWYfk.....',
    '.....kFWYfk.....',
    '......kxxk......',
    '......kLwk......',
    '......kLwk......',
    '......kLwk......',
    '......kLwk......',
    '......kLwk......',
    '......kLwk......',
    '......kLwk......',
    '......kLdk......',
    '.......kk.......',
    '................'] },
  { id: 'chest', name: 'Chest', rows: [
    '................',
    '................',
    '..kkkkkkkkkkkk..',
    '.kLLLLLLLLLLLLk.',
    '.kLwwwwwwwwwwdk.',
    '.kLwwwwwwwwwwdk.',
    '.kdddddYYdddddk.',
    '.kLwwwwyywwwwdk.',
    '.kLwwwwwwwwwwdk.',
    '.kLwwwwwwwwwwdk.',
    '.kLwwwwwwwwwwdk.',
    '.kLwwwwwwwwwwdk.',
    '.kLwwwwwwwwwwdk.',
    '.kddddddddddddk.',
    '..kkkkkkkkkkkk..',
    '................'] },
  { id: 'skull', name: 'Skull', rows: [
    '................',
    '................',
    '....kkkkkkkk....',
    '...kWWWWWWWWk...',
    '..kWWWWWWWWW1k..',
    '.kWWWWWWWWWWW1k.',
    '.kWWWWWWWWWWW1k.',
    '.kWkkkWWWWkkk1k.',
    '.kWkkkWWWWkkk1k.',
    '.kWWWWWkkWWWW1k.',
    '..k1WWWWWWWW1k..',
    '...kWkWkWkW1k...',
    '....k111111k....',
    '.....kkkkkk.....',
    '................',
    '................'] },
  { id: 'slime', name: 'Slime', rows: [
    '................',
    '................',
    '..kkkkkkkkkkkk..',
    '.kMMMMMMMMMMMnk.',
    '.kMmmmmmmmmmmnk.',
    '.kMmmmmmmmmmmnk.',
    '.kMmkkmmmmkkmnk.',
    '.kMmkkmmmmkkmnk.',
    '.kMmmmmmmmmmmnk.',
    '.kMmmmmmmmmmmnk.',
    '.kMmmmmkkmmmmnk.',
    '.kMmmmmmmmmmmnk.',
    '.kMmmmmmmmmmmnk.',
    '.knnnnnnnnnnnnk.',
    '..kkkkkkkkkkkk..',
    '................'] },
  { id: 'pig', name: 'Pig', rows: [
    '................',
    '................',
    '..kkkkkkkkkkkk..',
    '.kppppppppppppk.',
    '.kpppppppppppok.',
    '.kpppppppppppok.',
    '.kpWkppppppkWok.',
    '.kpppppppppppok.',
    '.kppppPPPPpppok.',
    '.kppppOPPOpppok.',
    '.kppppPPPPpppok.',
    '.kpppppppppppok.',
    '.kpppppppppppok.',
    '.kooooooooooook.',
    '..kkkkkkkkkkkk..',
    '................'] },
  { id: 'spider', name: 'Spider', rows: [
    '................',
    '..k..........k..',
    '.ksk..kkkk..ksk.',
    '..kskk1ss5kksk..',
    '.kkss1r55r5sskk.',
    'ksskks55555kkssk',
    '.kkss555555sskk.',
    'kskks555555skksk',
    '.kss55555555ssk.',
    '..kks5555555kk..',
    '.kss55555555ssk.',
    'kskkk555555kkksk',
    '.k...k5555k...k.',
    '......kkkk......',
    '................',
    '................'] },
  { id: 'ghost', name: 'Ghost', rows: [
    '................',
    '.....kkkkkk.....',
    '....kWWWWWWk....',
    '...kWWWWWWWWk...',
    '..kWWWWWWWWW1k..',
    '..kWWkkWWkkW1k..',
    '..kWWkkWWkkW1k..',
    '..kWWWWWWWWW1k..',
    '..kWWWWkkWWW1k..',
    '..kWWWWWWWWW1k..',
    '..kWWWWWWWWW1k..',
    '..kWWWWWWWWW1k..',
    '..kWWkkWWkkW1k..',
    '..kWk.kWWk.k1k..',
    '...k...kk...k...',
    '................'] },
  { id: 'mushroom', name: 'Mushroom', rows: [
    '................',
    '......kkkk......',
    '....kkrrrrkk....',
    '...krrWWrrrrk...',
    '..krrWWrrrWrrk..',
    '.krrrrrrrWWreek.',
    '.krWWrrrrrrreek.',
    '.krWWrrrrrreeek.',
    '.keeeeeeeeeeeek.',
    '..kkkWWWWW1kkk..',
    '....kWWWWW1k....',
    '....kWWWWW1k....',
    '....kWWWWW1k....',
    '....k111111k....',
    '.....kkkkkk.....',
    '................'] },
  { id: 'tree', name: 'Tree', rows: [
    '.....kkkkkk.....',
    '...kkGGGGggkk...',
    '..kGGGgggggggk..',
    '.kGGgggggGgggvk.',
    '.kGgggGgggggvvk.',
    'kGgggggggggvgvvk',
    'kGggGgggggggvvvk',
    '.kggggggggvvvvk.',
    '..kvggvvgvvvvk..',
    '...kkvvvvvvkk...',
    '.....kkLdkk.....',
    '......kLdk......',
    '......kLdk......',
    '.....kLLddk.....',
    '......kkkk......',
    '................'] },
  { id: 'fish', name: 'Fish', rows: [
    '................',
    '................',
    '................',
    '.......kkk......',
    '....kkkNNNkk.kk.',
    '...kBBBBbbbbkNNk',
    '..kBWkBBbbbbNNk.',
    '.kBBBBBBbbbbNNk.',
    '.kBBBBBbbbbbNNk.',
    '..kbbbbbbbbbNNk.',
    '...kbbbbbbbbkNNk',
    '....kkkNNkkk.kk.',
    '.......kk.......',
    '................',
    '................',
    '................'] },
  { id: 'flame', name: 'Flame', rows: [
    '................',
    '.......k........',
    '......kfk..k....',
    '.....kffk.kfk...',
    '...k.kfFfkkffk..',
    '..kfkffFFfkffk..',
    '..kfffFFFFfffk..',
    '.kffFFFFYYFfffk.',
    '.kfFFFFYYYYFffk.',
    '.kfFFYYYWYYYFFk.',
    '.kfFFYYWWWYYFFk.',
    '..kfFYYWWWYFFk..',
    '...kfFYYYYFFk...',
    '....kffFFffk....',
    '.....kkkkkk.....',
    '................'] },
  { id: 'key', name: 'Key', rows: [
    '................',
    '................',
    '................',
    '................',
    '..kkkk..........',
    '.kYYYYk.........',
    'kYYyyyykkkkkkkk.',
    'kYykkyyyyyyyyyyk',
    'kyykkyyhhhhhhhhk',
    'kyyyyyhkkkhhkhhk',
    '.khhhhk..khkkhk.',
    '..kkkk....k..k..',
    '................',
    '................',
    '................',
    '................'] },
  { id: 'star', name: 'Star', rows: [
    '................',
    '.......kk.......',
    '......kYhk......',
    '.....kYYyhk.....',
    '.....kYYyhk.....',
    '..kkkYYYyyhkkk..',
    '.kYYYYWYyyyyyhk.',
    '..kYYYYYyyyyhk..',
    '...kYYYYyyyhk...',
    '....kYYYyyhk....',
    '...kYYYYhyyhk...',
    '...kYYYkkhyhk...',
    '..kYYYk..khyhk..',
    '..kYYk....khhk..',
    '...kk......kk...',
    '................'] },
  { id: 'house', name: 'House', rows: [
    '................',
    '.......kk.......',
    '......krek......',
    '.....krreek.....',
    '....krrreeek....',
    '...krrrreeeek...',
    '..krrrrreeeeek..',
    '.keeeeeeeeeeeek.',
    '..kLLLLLLLLLwk..',
    '..kLBBLLddLLwk..',
    '..kLBBLLddLLwk..',
    '..kLLLLLddLLwk..',
    '..kLLLLLddLLwk..',
    '..kwwwwwddwwwk..',
    '...kkkkkkkkkk...',
    '................'] },
];

const COLORS = [
  { id: 'red', name: 'Red', hex: '#e2554a' },
  { id: 'orange', name: 'Orange', hex: '#f08a3c' },
  { id: 'amber', name: 'Amber', hex: '#e9b949' },
  { id: 'lime', name: 'Lime', hex: '#97c95a' },
  { id: 'green', name: 'Green', hex: '#3f9d5a' },
  { id: 'teal', name: 'Teal', hex: '#2f9e94' },
  { id: 'sky', name: 'Sky', hex: '#56b4e3' },
  { id: 'blue', name: 'Blue', hex: '#4a72d6' },
  { id: 'violet', name: 'Violet', hex: '#7c5bd6' },
  { id: 'pink', name: 'Pink', hex: '#df6fa8' },
  { id: 'slate', name: 'Slate', hex: '#5b6577' },
  { id: 'night', name: 'Night', hex: '#262a35' },
];

const symbolById = (id) => SYMBOLS.find((s) => s.id === id) || null;
const colorById = (id) => COLORS.find((c) => c.id === id) || null;

/** A stored { symbol, color } choice, cleaned; null when either part is unknown. */
function cleanStyle(style) {
  if (!style || typeof style !== 'object') return null;
  const symbol = symbolById(String(style.symbol || ''));
  const color = colorById(String(style.color || ''));
  return symbol && color ? { symbol: symbol.id, color: color.id } : null;
}

/** A random symbol on a random colour, for a new instance. */
function randomStyle(rand = Math.random) {
  return { symbol: SYMBOLS[Math.floor(rand() * SYMBOLS.length)].id, color: COLORS[Math.floor(rand() * COLORS.length)].id };
}

/** Whether a drawing character means something ('.' is empty). */
const known = (ch) => ch === '.' || Boolean(PALETTE[ch]);

/** The 16 x 16 drawing: a colour (#rrggbb) or null per pixel. */
function resolveSymbol(sym) {
  return sym.rows.map((row) => [...row].map((ch) => (ch === '.' ? null : PALETTE[ch])));
}

const hexRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

/** Encodes 8-bit RGBA pixels as a PNG (no filtering; zlib does the work). */
function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Blurs a size x size alpha map in place (box blur, both ways, twice: close to a soft gaussian). */
function blur(a, size, r) {
  const tmp = new Float32Array(a.length);
  const n = 2 * r + 1;
  const clamp = (v) => Math.min(size - 1, Math.max(0, v));
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < size; y++) {
      let sum = 0;
      for (let x = -r; x <= r; x++) sum += a[y * size + clamp(x)];
      for (let x = 0; x < size; x++) {
        tmp[y * size + x] = sum / n;
        sum += a[y * size + clamp(x + r + 1)] - a[y * size + clamp(x - r)];
      }
    }
    for (let x = 0; x < size; x++) {
      let sum = 0;
      for (let y = -r; y <= r; y++) sum += tmp[clamp(y) * size + x];
      for (let y = 0; y < size; y++) {
        a[y * size + x] = sum / n;
        sum += tmp[clamp(y + r + 1) * size + x] - tmp[clamp(y - r) * size + x];
      }
    }
  }
}

/**
 * The drawing with its shadow on a see-through square, size x size RGBA. It takes 13/16 of the width, centred
 * (at 256 px: 13 px per drawing pixel and a 24 px border, room for the shadow).
 */
function symbolLayer(symbolId, size = 256) {
  const sym = symbolById(symbolId);
  if (!sym) throw new Error('Pick a symbol and a colour.');
  const grid = resolveSymbol(sym);
  const cell = (size * 13) / 256;
  const pad = (size - cell * GRID) / 2;
  const edge = (i) => Math.round(pad + i * cell);
  // Shadow: the drawing's shape, a little lower, blurred and see-through.
  const shadow = new Float32Array(size * size);
  const drop = Math.max(1, Math.round(cell * 0.8));
  for (let gy = 0; gy < GRID; gy++) for (let gx = 0; gx < GRID; gx++) {
    if (!grid[gy][gx]) continue;
    for (let y = edge(gy) + drop; y < Math.min(size, edge(gy + 1) + drop); y++) for (let x = edge(gx); x < edge(gx + 1); x++) shadow[y * size + x] = 1;
  }
  blur(shadow, size, Math.max(1, Math.round(cell * 0.45)));
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) rgba[i * 4 + 3] = Math.round(Math.min(1, shadow[i]) * 0.42 * 255); // black at up to 42%
  for (let gy = 0; gy < GRID; gy++) for (let gx = 0; gx < GRID; gx++) {
    const hex = grid[gy][gx];
    if (!hex) continue;
    const [r, g, b] = hexRgb(hex);
    for (let y = edge(gy); y < edge(gy + 1); y++) for (let x = edge(gx); x < edge(gx + 1); x++) { const o = (y * size + x) * 4; rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = 255; }
  }
  return rgba;
}

/** The picture for a symbol on a background colour: a square PNG, size x size (256 gives whole pixels). */
function renderIcon(style, size = 256) {
  const st = cleanStyle(style);
  if (!st) throw new Error('Pick a symbol and a colour.');
  const bg = hexRgb(colorById(st.color).hex);
  const layer = symbolLayer(st.symbol, size);
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const a = layer[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) rgba[i * 4 + c] = Math.round(layer[i * 4 + c] * a + bg[c] * (1 - a));
    rgba[i * 4 + 3] = 255;
  }
  return encodePng(size, size, rgba);
}

let catalogCache = null;
/**
 * What the editor needs: each symbol as a see-through PNG (drawing + shadow) to lay over a background colour, so the
 * preview is exactly the saved picture.
 */
function catalog() {
  if (!catalogCache) {
    catalogCache = {
      artVersion: ART_VERSION,
      symbols: SYMBOLS.map((s) => ({ id: s.id, name: s.name, png: `data:image/png;base64,${encodePng(256, 256, symbolLayer(s.id, 256)).toString('base64')}` })),
      colors: COLORS.map((c) => ({ ...c })),
    };
  }
  return JSON.parse(JSON.stringify(catalogCache));
}

module.exports = { GRID, ART_VERSION, OUTLINE, PALETTE, SYMBOLS, COLORS, cleanStyle, randomStyle, resolveSymbol, symbolLayer, renderIcon, encodePng, catalog, symbolById, colorById, known };
