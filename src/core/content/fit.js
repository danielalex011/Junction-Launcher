'use strict';
// What can run together at all: the mod loader and the Minecraft version, before anything is downloaded or copied in.
// "Made for" is { loaders: ['fabric'], mcVersions: ['1.21.1'] }; an empty list means "doesn't say", which never blocks.
// (What the mods inside need from each other is modreqs.js / depfix.js.)
const { LOADER_NAMES } = require('../loaders');
const { rangeText } = require('./modreqs');

const KNOWN = ['fabric', 'quilt', 'forge', 'neoforge', 'vanilla'];
const loaderName = (t) => LOADER_NAMES[t] || t;

const ofInstance = (inst) => ({ loaders: [inst.loader?.type || 'vanilla'], mcVersions: inst.mcVersion ? [inst.mcVersion] : [] });
/** A pack's own file list (its manifest). */
const ofManifest = (m) => ({ loaders: [m.loader?.type || 'vanilla'], mcVersions: m.mcVersion ? [m.mcVersion] : [] });
/** A version as Modrinth / CurseForge list it. */
const ofVersion = (v) => ({ loaders: (v?.loaders || []).filter((l) => KNOWN.includes(l)), mcVersions: v?.gameVersions || [] });

const overlap = (a, b) => !a.length || !b.length || a.some((x) => b.includes(x));
/** Whether two things can be put together: one loader and one Minecraft version have to be common to both. */
const fits = (a, b) => overlap(a.loaders, b.loaders) && overlap(a.mcVersions, b.mcVersions);

/** CurseForge tags a 1.20.1 pack "1.20" too: in words, only the exact one is worth saying. */
const exact = (mcVersions) => mcVersions.filter((v) => !mcVersions.some((o) => o.startsWith(`${v}.`)));

/** "Fabric for 1.21.1". */
function madeFor({ loaders = [], mcVersions = [] }) {
  const l = loaders.map(loaderName).join(' or ');
  const said = exact(mcVersions);
  const v = said.length > 3 ? `${said.slice(0, 3).join(', ')} and more` : said.join(' or ');
  if (l && v) return `${l} for ${v}`;
  return l || (v ? `for ${v}` : 'for something else');
}

/** "Fabric 1.21.1", to say what to pick: "a version for Fabric 1.21.1". */
function setup({ loaders = [], mcVersions = [] }) {
  return [loaders.map(loaderName).join(' or '), exact(mcVersions).slice(0, 3).join(' or ')].filter(Boolean).join(' ') || 'this setup';
}

/** "Name (1.21.1) [NeoForge]" becomes "Name". */
const shortName = (n) => { const full = String(n || '').trim(); const cut = full.search(/\s[[(]/); const s = cut > 0 ? full.slice(0, cut).trim() : full; return s.length >= 3 ? s : full; };

/** "Cobblemon Official is Fabric for 1.21.1, Better MC is Forge for 1.20.1. They can't run together." */
const cantRun = (nameA, a, nameB, b) => `${nameA} is ${madeFor(a)}, ${nameB} is ${madeFor(b)}. They can't run together.`;

/**
 * The pack update to offer: the newest release (else the newest version) if it is newer by date than the installed one.
 * `here` (see ofInstance): only versions that fit it, for the packs of a two-pack instance, which can't change the Minecraft
 * version or the loader. Without it (one pack) an update may move both.
 */
function newestUpdate(versions, currentId, here = null) {
  const list = [...versions].sort((a, b) => new Date(b.date) - new Date(a.date));
  const cur = list.find((v) => String(v.id) === String(currentId));
  const usable = here ? list.filter((v) => fits(here, ofVersion(v))) : list;
  const latest = usable.find((v) => v.releaseType === 'release') || usable[0];
  if (!latest || String(latest.id) === String(currentId)) return null;
  if (cur && new Date(latest.date) <= new Date(cur.date)) return null;
  return latest;
}

/** Why one mod file can't go into `inst` (`misfit` from modreqs.jarMisfit). */
function misfitText(inst, file, misfit) {
  const here = `${inst.name} is ${madeFor(ofInstance(inst))}`;
  if (misfit.kind === 'minecraft') return `${file} needs Minecraft ${rangeText(misfit.dep).replace(/^version /, '')}. ${here}, so they can't run together.`;
  const what = `${file} is a ${misfit.loaders.map(loaderName).join(' / ')} mod`;
  if (misfit.kind === 'vanilla') return `${what}, ${here}. Mods need a mod loader.`;
  const connector = inst.loader?.type === 'neoforge' && misfit.loaders.includes('fabric') ? ' (NeoForge only loads Fabric mods with Sinytra Connector installed.)' : '';
  return `${what}, ${here}. They can't run together.${connector}`;
}

module.exports = { ofInstance, ofManifest, ofVersion, fits, newestUpdate, madeFor, setup, shortName, cantRun, misfitText, loaderName };
