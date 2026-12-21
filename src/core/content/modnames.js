'use strict';
// Names for mod IDs, for sentences people read ("Fabric API is missing", not "fabric-api is missing"). Pure.
// Fabric API ships as ~40 modules with their own IDs (fabric-networking-api-v1, fabric-resource-conditions-api-v1, ...): a mod
// may ask for any of them, but they all come from one download, so they are folded into "fabric-api".

// Fabric API's modules without a "-v<n>" ending, and its old ID ("fabric", until 2021).
const FABRIC_API_IDS = new Set(['fabric-api', 'fabric', 'fabric-api-base', 'fabric-renderer-indigo']);
// IDs shaped like a module that are separate mods.
const NOT_FABRIC_API = new Set(['fabric-permissions-api-v0', 'fabric-language-kotlin', 'fabric-loader', 'fabricloader']);

/** The ID a mod is downloaded as: Fabric API's modules become 'fabric-api'; anything else stays (lower case). */
function foldModId(id) {
  const l = String(id || '').trim().toLowerCase();
  if (!l || NOT_FABRIC_API.has(l)) return l;
  if (FABRIC_API_IDS.has(l) || /^fabric-[a-z0-9-]+-v\d+$/.test(l)) return 'fabric-api';
  return l;
}

// Libraries many mods ask for by ID, with the names their pages use. Only for IDs the instance doesn't have installed.
const KNOWN_NAMES = {
  'fabric-api': 'Fabric API',
  'fabric-language-kotlin': 'Fabric Language Kotlin',
  'fabric-permissions-api-v0': 'fabric-permissions-api',
  quilted_fabric_api: 'Quilted Fabric API',
  'cloth-config': 'Cloth Config API',
  'cloth-config2': 'Cloth Config API',
  architectury: 'Architectury API',
  modmenu: 'Mod Menu',
  yet_another_config_lib_v3: 'YetAnotherConfigLib',
  geckolib: 'GeckoLib',
  forgeconfigapiport: 'Forge Config API Port',
  kotlinforforge: 'Kotlin for Forge',
  balm: 'Balm',
  puzzleslib: 'Puzzles Lib',
  collective: 'Collective',
  bookshelf: 'Bookshelf',
  resourcefullib: 'Resourceful Lib',
  moonlight: 'Moonlight Lib',
  creativecore: 'CreativeCore',
  cristellib: 'Cristel Lib',
  owo: 'oωo (owo-lib)',
  trinkets: 'Trinkets',
  curios: 'Curios API',
  jei: 'Just Enough Items',
  sodium: 'Sodium',
  iris: 'Iris Shaders',
  indium: 'Indium',
  lithium: 'Lithium',
  'placeholder-api': 'Text Placeholder API',
  almanac: 'Almanac',
  monolib: 'MonoLib',
  lambdynlights: 'LambDynamicLights',
};

/**
 * The name to show for a mod ID. mods: the instance's mod list ([{ modId, title }], switched off ones too). logName: the
 * name the loader printed, if any (it often just repeats the ID). Installed title > a name the log gave > known name > the ID.
 */
function modName(id, { mods = [], logName = null } = {}) {
  const f = foldModId(id);
  if (!f) return logName || 'a mod';
  const hit = (Array.isArray(mods) ? mods : []).find((m) => m?.modId && foldModId(m.modId) === f && m.title);
  if (hit) return hit.title;
  if (f === 'fabric-api') return KNOWN_NAMES['fabric-api']; // a module's own name ("Fabric Resource Conditions API (v1)") isn't what you download
  const given = logName && String(logName).trim();
  if (given && given.toLowerCase() !== String(id).toLowerCase()) return given;
  return KNOWN_NAMES[f] || String(id);
}

module.exports = { foldModId, modName, KNOWN_NAMES };
