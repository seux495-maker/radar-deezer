// Robot du vendredi : récupère les singles et EP récents des artistes suivis
// et les enregistre dans nouveautes.json (lu ensuite par la page).
// Chaque titre est vérifié : année d'enregistrement récente (code ISRC) et correspondance exacte sur Deezer.
import { readFile, writeFile } from 'node:fs/promises';

const USER = process.env.DEEZER_USER || '533606845';
const FILE = 'nouveautes.json';
const API = 'https://api.deezer.com';
const KEEP_DAYS = 56; // on garde 8 semaines
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Débit contrôlé : Deezer limite à ~50 requêtes / 5 s
const times = [];
async function rl(){
  const WIN = 5000, MAX = 40;
  for(;;){
    const now = Date.now();
    while(times.length && now - times[0] > WIN) times.shift();
    if(times.length < MAX){ times.push(now); return; }
    await sleep(WIN - (now - times[0]) + 20);
  }
}
async function get(url, tries = 5){
  let last;
  for(let a = 0; a < tries; a++){
    await rl();
    try{
      const r = await fetch(url);
      if(!r.ok) throw new Error('HTTP ' + r.status);
      const d = await r.json();
      if(d && d.error) throw new Error(d.error.message || JSON.stringify(d.error));
      return d;
    }catch(e){ last = e; await sleep(1500 * (a + 1)); }
  }
  throw last;
}

let db = { updated: null, releases: [] };
try{ db = JSON.parse(await readFile(FILE, 'utf8')); }catch(e){}
if(!Array.isArray(db.releases)) db.releases = [];

const now = new Date();
const nowIso = now.toISOString();
const today = nowIso.slice(0, 10);
// Recherche depuis la dernière synchro (avec 3 jours de marge), entre 10 et 60 jours
let lookback = 14;
if(db.updated){
  const days = Math.ceil((now - new Date(db.updated)) / 86400000) + 3;
  lookback = Math.min(60, Math.max(10, days));
}
// Date de départ fixe : on ne remonte jamais avant le 18 déc. 2026 (inutile après quelques semaines)
const START = '2026-12-18';
const cutoff = [new Date(now - lookback * 86400000).toISOString().slice(0, 10), START].sort().pop();
console.log(`Recherche des sorties du ${cutoff} au ${today}`);

// Artistes suivis
let artists = [];
for(let url = `${API}/user/${USER}/artists?limit=100`; url;){
  const d = await get(url);
  artists = artists.concat(d.data || []);
  url = d.next || null;
}
if(!artists.length){ console.error('Aucun artiste suivi trouvé : arrêt.'); process.exit(1); }
console.log(`${artists.length} artistes suivis`);

// Singles et EP récents de chaque artiste (date de sortie de la sortie dans la période)
async function recent(artist){
  const out = [];
  let url = `${API}/artist/${artist.id}/albums?limit=100`, pages = 0;
  while(url && pages < 6){
    const d = await get(url); pages++;
    for(const a of d.data || []){
      const t = (a.record_type || '').toLowerCase();
      if((t === 'single' || t === 'ep') && a.release_date && a.release_date >= cutoff && a.release_date <= today){
        out.push({ ...a, _type: t });
      }
    }
    url = d.next || null;
  }
  return out;
}

// Année d'enregistrement lue dans le code ISRC du titre (ex. GBAYE9600123 -> 1996).
// La date "release_date" d'un titre chez Deezer est celle de la sortie qui le contient : une sortie récente
// qui reprend un vieux tube a donc une date récente. Le code ISRC, lui, garde l'année d'origine.
function isrcYear(isrc){
  const m = /^[A-Z]{2}[A-Z0-9]{3}(\d{2})\d{5}$/.exec(String(isrc || '').replace(/[-\s]/g, '').toUpperCase());
  if(!m) return null;
  const yy = Number(m[1]), cur = now.getUTCFullYear() % 100;
  return yy <= cur + 1 ? 2000 + yy : 1900 + yy;
}
const MIN_YEAR = now.getUTCFullYear() - 1; // un titre enregistré avant l'année dernière n'est pas une nouveauté

// Vérification d'un titre : écarté si son ISRC date d'avant l'année dernière
// ou si sa date de sortie connue est hors période. En cas de doute ou d'erreur, on garde le titre.
async function trackDateOk(track){
  try{
    const d = await get(`${API}/track/${track.id}`);
    const y = isrcYear(d && d.isrc);
    if(y !== null && y < MIN_YEAR) return { ok: false, why: `enregistré en ${y} (code ISRC ${d.isrc})` };
    const rd = d && d.release_date;
    if(rd && !rd.startsWith('0000') && (rd < cutoff || rd > today)) return { ok: false, why: `date de sortie ${rd}` };
    return { ok: true };
  }catch(e){
    return { ok: true };
  }
}

// Nettoyage d'une ligne « Artiste - Titre » (identique à celui de la page) : on enlève (…), […], « - Remastered… », « feat. … ».
function tmmClean(line){
  const i = line.indexOf(' - ');
  if(i < 0) return line.trim();
  const artist = line.slice(0, i).trim();
  const raw = line.slice(i + 3).trim();
  let t = raw.replace(/\s+[\(\[][^\)\]]*[\)\]]/g, ' ')
             .replace(/\s+-\s+.*$/, '')
             .replace(/\s+(feat\.?|ft\.?|featuring)\s+.*$/i, '')
             .replace(/\s{2,}/g, ' ').trim();
  if(!t) t = raw;
  return artist + ' - ' + t;
}
const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// Vérification stricte : le titre n'est gardé que si la recherche Deezer renvoie exactement le même artiste et le même titre.
// (c'est ce que fait Tune My Music ensuite). Sinon on ne met rien.
const matchCache = new Map();
// Cherche la ligne sur Deezer (recherche précise, puis recherche simple) et regarde les 5 premiers résultats.
// Renvoie { ok, top } : ok = un résultat a exactement le même artiste et le même titre ; top = ce que Deezer propose en premier.
async function matchesDeezer(line){
  if(matchCache.has(line)) return matchCache.get(line);
  const res = { ok: false, top: 'aucun résultat' };
  const i = line.indexOf(' - ');
  if(i > 0){
    const a = line.slice(0, i), t = line.slice(i + 3);
    const clean = x => x.replace(/"/g, ' ');
    const queries = [`artist:"${clean(a)}" track:"${clean(t)}"`, `${clean(a)} ${clean(t)}`];
    for(const q of queries){
      try{
        const d = await get(`${API}/search?limit=5&q=${encodeURIComponent(q)}`);
        const list = (d && d.data) || [];
        if(list[0] && res.top === 'aucun résultat') res.top = `${list[0].artist && list[0].artist.name} - ${list[0].title}`;
        if(list.some(r => norm(r.artist && r.artist.name) === norm(a) && norm(tmmClean('x - ' + r.title).slice(4)) === norm(t))){ res.ok = true; break; }
      }catch(e){ res.top = 'erreur de recherche'; }
    }
  }
  matchCache.set(line, res);
  return res;
}
const unmatched = [];

const known = new Set(db.releases.map(r => String(r.id)));
const knownKey = new Set(db.releases.map(r => (r.artist + '|' + r.title).toLowerCase().trim()));
const added = [];
const dropped = [];
let errors = 0;
const queue = artists.slice();
async function worker(){
  while(queue.length){
    const artist = queue.shift();
    try{
      for(const rel of await recent(artist)){
        const key = (artist.name + '|' + rel.title).toLowerCase().trim();
        if(known.has(String(rel.id)) || knownKey.has(key)) continue;
        known.add(String(rel.id)); knownKey.add(key);
        // titres de la sortie
        let tracks = [];
        for(let url = `${API}/album/${rel.id}/tracks?limit=100`; url;){
          const d = await get(url);
          tracks = tracks.concat(d.data || []);
          url = d.next || null;
        }
        // vérification de la date de chaque titre
        const kept = [];
        for(const t of tracks){
          const v = await trackDateOk(t);
          const line = `${(t.artist && t.artist.name) || artist.name} - ${t.title}`;
          if(v.ok) kept.push(line);
          else dropped.push(`${line} (${v.why}, sortie "${rel.title}" du ${rel.release_date})`);
        }
        // nettoyage puis vérification stricte de chaque ligne
        const lines = [];
        for(const l of new Set(kept.map(tmmClean))){
          const m = await matchesDeezer(l);
          if(m.ok) lines.push(l);
          else unmatched.push(`${l} (sortie "${rel.title}") -> Deezer propose : ${m.top}`);
        }
        if(!lines.length) continue;
        added.push({ id: rel.id, artist: artist.name, title: rel.title, type: rel._type, date: rel.release_date, found: nowIso, tracks: lines });
      }
    }catch(e){
      errors++;
      console.error(`Erreur sur ${artist.name} : ${e.message}`);
    }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));

// Trop d'erreurs : on n'écrit rien pour ne pas perdre de sorties (le vendredi suivant rattrapera)
if(errors > artists.length * 0.2){
  console.error(`${errors} erreurs sur ${artists.length} artistes : fichier non modifié.`);
  process.exit(1);
}

const keepCutoff = new Date(now - KEEP_DAYS * 86400000).toISOString().slice(0, 10);
db.releases = db.releases.concat(added).filter(r => r.date >= keepCutoff);
db.updated = nowIso;
db.userId = USER;
await writeFile(FILE, JSON.stringify(db, null, 1) + '\n');

const dates = added.map(r => r.date).sort();
console.log(`${added.length} nouvelle(s) sortie(s) ajoutée(s)` + (dates.length ? ` (sorties datées du ${dates[0]} au ${dates[dates.length - 1]})` : '') + `, ${db.releases.length} au total, ${errors} erreur(s).`);
const report = [
  `Synchro du ${nowIso} : sorties du ${cutoff} au ${today}`,
  `${added.length} sortie(s) ajoutée(s), ${added.reduce((n, r) => n + r.tracks.length, 0)} titre(s) gardé(s), ${dropped.length} ancien(s) écarté(s), ${unmatched.length} non reconnu(s)`,
  '', 'ANCIENS (code ISRC) :', ...dropped.map(l => ' - ' + l),
  '', 'NON AJOUTES (pas la même chose sur Deezer) :', ...unmatched.map(l => ' - ' + l), ''
].join('\n');
await writeFile('nouveautes-log.txt', report);
if(unmatched.length){
  console.log(`${unmatched.length} titre(s) non ajouté(s) car Deezer ne renvoie pas exactement le même artiste et titre :`);
  for(const l of unmatched) console.log(' - ' + l);
}
if(dropped.length){
  console.log(`${dropped.length} titre(s) écarté(s) car anciens :`);
  for(const l of dropped) console.log(' - ' + l);
}
