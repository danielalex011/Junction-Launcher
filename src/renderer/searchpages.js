'use strict';
// Searching Modrinth and CurseForge page by page: shared by the Browse page and the small search lists inside windows (miniSearch).
// Plain script: shares one global scope with the other src/renderer files (load order is in index.html).

const SEARCH_SORTS = [{ value: 'relevance', label: 'Relevance' }, { value: 'downloads', label: 'Most downloads' }, { value: 'follows', label: 'Most followed' }, { value: 'updated', label: 'Recently updated' }, { value: 'newest', label: 'Newest' }];

/**
 * One search, a page at a time from both sites. start(params) asks for the first page, next() for the one after it (same params).
 * Both resolve to { hits (only ones not shown before), warnings }, or to null when the answer no longer matters: a newer search
 * was started, or next() has nothing to do. A page that failed is asked for again by the following next().
 */
function searchPager(pageSize = 20) {
  let seq = 0;
  let params = null;
  let page = 0;
  let totals = {};
  let seen = new Set();
  let busy = false;
  let more = false;
  async function ask(n) {
    const mine = seq;
    busy = true;
    try {
      const r = await call('browse:search', { ...params, page: n, pageSize });
      if (mine !== seq) return null;
      // Nothing came back because a site didn't answer: that is not the end of the results.
      if (n && !r.hits.length && r.searched.some((s) => !(s in r.totals))) throw new Error(r.warnings.join(' '));
      page = n;
      totals = { ...totals, ...r.totals };
      more = r.hits.length > 0 && Object.values(totals).some((t) => t > (n + 1) * pageSize);
      const ids = (x) => [x, ...(x.alsoOn || [])].map((s) => `${s.source}:${s.id}`);
      const hits = r.hits.filter((x) => !ids(x).some((id) => seen.has(id))); // a list that moved between two pages repeats some
      for (const x of hits) for (const id of ids(x)) seen.add(id);
      return { hits, warnings: r.warnings };
    } catch (e) {
      if (mine !== seq) return null;
      throw e;
    } finally { if (mine === seq) busy = false; }
  }
  const reset = (p) => { seq++; params = p; page = 0; totals = {}; seen = new Set(); busy = false; more = false; };
  return {
    start: (p) => { reset({ ...p }); return ask(0); },
    next: async () => (more && !busy ? ask(page + 1) : null),
    stop: () => reset(null),
    hasMore: () => more,
  };
}
