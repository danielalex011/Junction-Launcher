'use strict';
// JUNCTION'S OWN KNOWLEDGE. Nothing here comes from the mods: it is what is known about pairs of mods that don't say it
// themselves. Keep it short, only add what has a source, and name the source next to the entry.

/**
 * Which line of one mod another goes with, for jars that declare nothing about it. It is only used when the mod's own file
 * says nothing about `with`, and counts like a requirement the loader would enforce (the game does not start without it).
 */
const GOES_WITH = [
  // Iris for NeoForge declares no Sodium requirement at all (neoforge.mods.toml of 1.8.14-beta.1 names only Minecraft and
  // Embeddium). Source: the Sodium version each release lists as required on Iris's Modrinth page, and the change note of
  // 1.8.14-beta.1, "Updates to Sodium 0.8". 1.8.14-beta.1 with Sodium 0.8.13 was started on NeoForge 21.1.265 (2026-12-04)
  // and reached an animated main menu.
  { mod: 'iris', with: 'sodium', mc: ['1.21', '1.21.1'], versions: '>=1.8.0-0 <=1.8.12', range: '0.6.x' },
  { mod: 'iris', with: 'sodium', mc: ['1.21', '1.21.1'], versions: '1.8.14-beta.1', range: '0.8.x' },
];

module.exports = { GOES_WITH };
