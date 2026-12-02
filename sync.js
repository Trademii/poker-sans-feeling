/* Synchronisation de la progression avec un dépôt GitHub privé, via l'API REST.
   Sans dépendance. Le jeton (clé) vient de l'utilisatrice : il n'est jamais affiché ni journalisé ici.
   merge et same restent dans la page (une seule copie) et sont injectés. */
(function (root) {
  'use strict';
  const API = 'https://api.github.com/repos/Trademii/poker-progression/contents/';
  const PREFIX = 'PSF1:';
  const EMPTY = () => ({ lv: {}, q: {} });

  function toB64(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function fromB64(b64) {
    const bin = atob(String(b64).replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  }

  /* Code de secours : PSF1: + JSON en base64 UTF-8. decode renvoie null si le code n'est pas valide. */
  function encode(state) { return PREFIX + toB64(JSON.stringify(state)); }
  function decode(code) {
    try {
      const t = String(code).replace(/\s+/g, '');
      if (t.slice(0, PREFIX.length) !== PREFIX) return null;
      const o = JSON.parse(fromB64(t.slice(PREFIX.length)));
      const ok = x => x && typeof x === 'object' && !Array.isArray(x);
      return ok(o) && ok(o.lv) && ok(o.q) ? o : null;
    } catch (e) { return null; }
  }

  /* objectifs.json (écrit par Claude) : { date, source, items: [{ titre, pourquoi, score }] }.
     Renvoie une copie nettoyée (textes seulement, 5 objectifs au plus) ou null si rien d'utilisable. */
  function objectifs(d) {
    const s = x => typeof x === 'string' ? x : '';
    if (!d || typeof d !== 'object' || !Array.isArray(d.items)) return null;
    const items = d.items.filter(i => i && s(i.titre)).slice(0, 5).map(i => ({ titre: s(i.titre), pourquoi: s(i.pourquoi), score: s(i.score) }));
    return items.length ? { date: s(d.date), source: s(d.source), items } : null;
  }

  /* points.json (écrit par outils/points.py) : { date, anki_date, lignes: [{ label, n, pts }], phase: { n, nom, criteres: [{ label, fait, cible }] } }.
     Renvoie une copie nettoyée (nombres finis et positifs) ou null. Le total est recalculé ici. */
  function points(d) {
    const s = x => typeof x === 'string' ? x : '';
    const n = x => typeof x === 'number' && isFinite(x) && x > 0 ? x : 0;
    if (!d || typeof d !== 'object' || !Array.isArray(d.lignes)) return null;
    const lignes = d.lignes.filter(l => l && s(l.label)).slice(0, 20).map(l => ({ label: s(l.label), n: n(l.n), pts: n(l.pts) }));
    if (!lignes.length) return null;
    let phase = null;
    const p = d.phase;
    if (p && typeof p === 'object' && s(p.nom) && Array.isArray(p.criteres)) {
      phase = { n: n(p.n), nom: s(p.nom), criteres: p.criteres.filter(c => c && s(c.label) && n(c.cible)).slice(0, 8).map(c => ({ label: s(c.label), fait: n(c.fait), cible: n(c.cible) })) };
    }
    return { date: s(d.date), anki_date: s(d.anki_date), total: lignes.reduce((t, l) => t + l.pts, 0), lignes, phase };
  }

  /* o : { fetch, merge, same, getToken(), getState(), setState(s), onStatus(st), onConfirm(levels), onObjectifs(obj|null), onPoints(pts|null) }
     états : none (pas de clé), pending, ok, offline, denied, error */
  function create(o) {
    let running = null, again = false;
    const setStatus = st => { try { o.onStatus && o.onStatus(st); } catch (e) {} return st; };
    const headers = tok => ({ Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' });

    async function call(name, init) {
      const tok = o.getToken();
      let r;
      try { r = await o.fetch(API + name, Object.assign({ headers: headers(tok), cache: 'no-store' }, init)); }
      catch (e) { return { st: 'offline' }; }
      return r;
    }
    const failure = r => r.status === 401 || r.status === 403 ? 'denied' : 'error';

    async function get(name) {
      const r = await call(name, { method: 'GET' });
      if (r.st) return r;
      if (r.status === 404) return { st: 'absent' };
      if (!r.ok) return { st: failure(r) };
      try {
        const j = await r.json();
        return { st: 'ok', sha: j.sha, data: JSON.parse(fromB64(j.content)) };
      } catch (e) { return { st: 'error' }; }
    }

    async function put(data, sha) {
      const body = { message: 'Progression', content: toB64(JSON.stringify(data)) };
      if (sha) body.sha = sha;
      const r = await call('progression.json', { method: 'PUT', body: JSON.stringify(body) });
      if (r.st) return r.st;
      if (r.status === 409 || r.status === 422) return 'retry';
      if (r.status === 404) return 'denied'; /* dépôt privé invisible pour cette clé */
      return r.ok ? 'ok' : failure(r);
    }

    async function pass() {
      if (!o.getToken()) return setStatus('none');
      for (let n = 0; n < 3; n++) {
        const r = await get('progression.json');
        if (r.st !== 'ok' && r.st !== 'absent') return setStatus(r.st);
        const remote = r.st === 'ok' ? r.data : EMPTY();
        const local = o.getState();
        const m = o.merge(local, remote);
        if (!o.same(m, local)) o.setState(m);
        if (r.st === 'ok' && o.same(m, o.merge(remote, EMPTY()))) return setStatus('ok');
        const w = await put(m, r.sha);
        if (w === 'ok') return setStatus('ok');
        if (w !== 'retry') return setStatus(w);
      }
      return setStatus('error');
    }

    /* Écritures sérialisées : une demande reçue pendant une passe en déclenche une seule autre. */
    function push() {
      if (running) { again = true; return running; }
      running = (async () => {
        let st = 'none';
        try { do { again = false; st = await pass(); } while (again); } catch (e) { st = setStatus('error'); }
        return st;
      })().finally(() => { running = null; });
      return running;
    }

    async function start() {
      const st = await push();
      if (st !== 'ok') return st;
      try {
        const r = await get('confirm.json');
        if (r.st === 'absent') o.onConfirm && o.onConfirm({});
        else if (r.st === 'ok') o.onConfirm && o.onConfirm((r.data && typeof r.data.levels === 'object' && r.data.levels) || {});
        else if (r.st === 'denied') return setStatus('denied');
      } catch (e) {}
      try {
        const r = await get('objectifs.json');
        if (r.st === 'absent') o.onObjectifs && o.onObjectifs(null);
        else if (r.st === 'ok') o.onObjectifs && o.onObjectifs(objectifs(r.data));
      } catch (e) {}
      try {
        const r = await get('points.json');
        if (r.st === 'absent') o.onPoints && o.onPoints(null);
        else if (r.st === 'ok') o.onPoints && o.onPoints(points(r.data));
      } catch (e) {}
      return st;
    }

    return { push, start };
  }

  const api = { create, encode, decode, objectifs, points };
  root.PokerSync = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
