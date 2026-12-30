/*
 * Publications loader.
 *
 * Builds the publication list at runtime from external bibliographic sources:
 *   1. dblp (primary)      - queried through the public SPARQL endpoint (CORS enabled)
 *   2. OpenAlex (secondary) - adds DOI-registered works that dblp does not index
 * Small manual adjustments (exclusions, venue fixes) live in data/publications-config.json.
 * If both live sources are unreachable, data/bibliography.bib is used as an offline snapshot.
 *
 * Usage: PublicationsData.load().then(result => ...)
 *   result = { entries: [...], sources: { dblp, openalex }, fallback, profiles }
 *   entry  = { id, type, title, authors: [..], venue, year, url, doi, source,
 *              date, pdf }   (from OpenAlex when available: the full publication date and the
 *              best free-to-read copy { url, label }, e.g. UPCommons or arXiv)
 *   type   ∈ article | inproceedings | incollection | book | column | misc (pre-print)
 */
(function () {
    const CONFIG_URL = 'data/publications-config.json';
    const FALLBACK_URL = 'data/bibliography.bib';
    const DBLP_SPARQL = 'https://sparql.dblp.org/sparql';
    const OPENALEX_API = 'https://api.openalex.org/works';
    const CACHE_KEY = 'publications-cache-v7';
    const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
    const TYPE_ORDER = ['article', 'inproceedings', 'incollection', 'book', 'column', 'misc'];

    let pending = null;

    // ---------- helpers ----------

    function cleanTitle(title) {
        return (title || '').replace(/\s+/g, ' ').replace(/\.\s*$/, '').trim();
    }

    function cleanAuthorName(name) {
        // dblp disambiguates homonyms with a numeric suffix ("Xavier Franch 0001")
        return (name || '').replace(/\s+\d{4}$/, '').trim();
    }

    function normalizeDoi(doi) {
        return (doi || '').toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').trim();
    }

    const STOPWORDS = new Set(['a', 'an', 'the', 'of', 'for', 'in', 'on', 'and', 'to', 'with', 'from', 'by', 'using']);

    function titleTokens(title) {
        return new Set(
            (title || '').toLowerCase()
                .normalize('NFD').replace(/[̀-ͯ]/g, '')
                .replace(/[^a-z0-9]+/g, ' ')
                .split(' ')
                .map(t => t.replace(/(ies|es|s)$/, ''))
                .filter(t => t && !STOPWORDS.has(t))
        );
    }

    function similarTitles(a, b) {
        const ta = titleTokens(a), tb = titleTokens(b);
        if (!ta.size || !tb.size) return false;
        let common = 0;
        ta.forEach(t => { if (tb.has(t)) common++; });
        return common / (ta.size + tb.size - common) >= 0.6;
    }

    function readCache() {
        try {
            const cached = JSON.parse(localStorage.getItem(CACHE_KEY));
            if (cached && Date.now() - cached.time < CACHE_TTL_MS) return cached.result;
        } catch (e) { /* storage unavailable */ }
        return null;
    }

    function writeCache(result) {
        try {
            localStorage.setItem(CACHE_KEY, JSON.stringify({ time: Date.now(), result }));
        } catch (e) { /* storage unavailable */ }
    }

    function fetchJson(url, options) {
        return fetch(url, options).then(response => {
            if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
            return response.json();
        });
    }

    // ---------- dblp ----------

    function dblpQuery(pid) {
        return `
PREFIX dblp: <https://dblp.org/rdf/schema#>
SELECT ?p (SAMPLE(?title) AS ?t) (SAMPLE(?year) AS ?y) (SAMPLE(?bibType) AS ?bt)
       (SAMPLE(?venue) AS ?v) (SAMPLE(?parentTitle) AS ?pt) (SAMPLE(?doi) AS ?d) (SAMPLE(?ee) AS ?e)
       (GROUP_CONCAT(DISTINCT CONCAT(STR(?ord), "\\t", ?name); SEPARATOR="\\n") AS ?authors)
WHERE {
  ?p dblp:authoredBy <https://dblp.org/pid/${pid}> ;
     dblp:title ?title ; dblp:yearOfPublication ?year ; dblp:bibtexType ?bibType ;
     dblp:hasSignature ?sig .
  ?sig dblp:signatureOrdinal ?ord ; dblp:signatureDblpName ?name .
  OPTIONAL { ?p dblp:publishedIn ?venue }
  OPTIONAL { ?p dblp:publishedAsPartOf ?parent . ?parent dblp:title ?parentTitle }
  OPTIONAL { ?p dblp:doi ?doi }
  OPTIONAL { ?p dblp:primaryDocumentPage ?ee }
}
GROUP BY ?p`;
    }

    function loadDblp(pid) {
        const url = `${DBLP_SPARQL}?query=${encodeURIComponent(dblpQuery(pid))}`;
        return fetchJson(url, { headers: { Accept: 'application/sparql-results+json' } })
            .then(data => data.results.bindings.map(row => {
                const get = key => (row[key] ? row[key].value : '');
                const bibType = get('bt').split('#').pop().toLowerCase();
                const venueShort = get('v');
                const isCorr = bibType === 'article' && venueShort === 'CoRR';

                let type = bibType;
                if (isCorr) type = 'misc';
                else if (bibType === 'book') type = 'book';

                let venue = venueShort;
                if (isCorr) venue = 'arXiv';
                else if (bibType === 'inproceedings' || bibType === 'incollection') {
                    venue = cleanTitle(get('pt')) || venueShort;
                }

                const authors = get('authors').split('\n')
                    .map(line => line.split('\t'))
                    .sort((a, b) => Number(a[0]) - Number(b[0]))
                    .map(parts => cleanAuthorName(parts[1]));

                const doi = normalizeDoi(get('d'));
                return {
                    id: 'dblp:' + get('p').replace('https://dblp.org/rec/', ''),
                    rawType: bibType,
                    type,
                    title: cleanTitle(get('t')),
                    authors,
                    venue,
                    year: get('y'),
                    doi,
                    url: get('e') || (doi ? `https://doi.org/${doi}` : ''),
                    source: 'dblp'
                };
            }));
    }

    // ---------- OpenAlex ----------

    const OPENALEX_TYPES = {
        'article': 'article',
        'conference-paper': 'inproceedings',
        'book-chapter': 'incollection',
        'book': 'book',
        'preprint': 'misc',
        'review': 'misc'
    };

    function rawAuthorName(raw) {
        const name = (raw || '').replace(/\s+/g, ' ').trim();
        const parts = name.split(',');
        // "Last, First" -> "First Last"
        return parts.length === 2 ? `${parts[1].trim()} ${parts[0].trim()}` : name;
    }

    // Best free-to-read copy of a work: institutional repository (UPCommons) first, then arXiv,
    // then other repositories/publishers. Lower rank = preferred; direct PDFs beat landing pages.
    function pickOpenAccess(locations) {
        let best = null;
        (locations || []).forEach(location => {
            const url = location.pdf_url || location.landing_page_url;
            if (!location.is_oa || !url) return;
            let rank, label;
            if (/upcommons\.upc\.edu|hdl\.handle\.net\/2117\//i.test(url)) { rank = 0; label = 'UPCommons'; }
            else if (/arxiv\.org/i.test(url)) { rank = 1; label = 'arXiv'; }
            else if (/ceur-ws\.org/i.test(url)) { rank = 2; label = 'CEUR-WS'; }
            else if (/zenodo|figshare/i.test(url)) { rank = 5; label = 'Zenodo'; }
            else { rank = location.pdf_url ? 3 : 4; label = 'Open access'; }
            rank += location.pdf_url ? 0 : 0.5;
            if (!best || rank < best.rank) best = { url, label, rank };
        });
        return best;
    }

    function loadOpenAlex(authorId) {
        const url = `${OPENALEX_API}?filter=author.id:${authorId}&per_page=200` +
            '&select=id,doi,title,publication_year,publication_date,type,authorships,primary_location,locations';
        return fetchJson(url).then(data => data.results.map(work => {
            const location = work.primary_location || {};
            const source = location.source || {};
            const isArxiv = /arxiv/i.test(source.display_name || '');
            let type = OPENALEX_TYPES[work.type] || null;
            if (isArxiv) type = 'misc';
            // Deposits in repositories (UPCommons, Zenodo, ...) are never listed as publications of their
            // own, but they are kept: they are often the free copy of a paper that dblp lists
            const repository = source.type === 'repository' && !isArxiv;

            const doi = normalizeDoi(work.doi);
            return {
                id: 'openalex:' + (work.id || '').replace('https://openalex.org/', ''),
                rawType: work.type,
                type,
                title: cleanTitle(work.title),
                // Prefer the name as printed on the paper: OpenAlex's author disambiguation can
                // link an author to someone else's profile (and display that profile's name)
                authors: (work.authorships || []).map(a => rawAuthorName(a.raw_author_name) || (a.author && a.author.display_name)),
                venue: isArxiv ? 'arXiv' : (source.display_name || ''),
                year: String(work.publication_year || ''),
                date: work.publication_date || '',
                pdf: pickOpenAccess(work.locations),
                repository,
                doi,
                url: doi ? `https://doi.org/${doi}` : (location.landing_page_url || ''),
                source: 'openalex'
            };
        // DOI-less works are kept: they can still enrich dblp entries (dates, PDFs, citations)
        }).filter(entry => entry.type && entry.title));
    }

    // ---------- offline snapshot ----------

    function loadFallbackBib() {
        return fetch(FALLBACK_URL)
            .then(response => {
                if (!response.ok) throw new Error(`HTTP ${response.status} for ${FALLBACK_URL}`);
                return response.text();
            })
            .then(bibtex => {
                if (typeof bibtexParse === 'undefined') throw new Error('BibTeX parser not available');
                const raw = bibtex.split(/\n(?=@)/);
                const entries = [];
                raw.forEach(chunk => {
                    try {
                        const parsed = bibtexParse.toJSON(chunk);
                        if (parsed && parsed[0] && parsed[0].entryTags) entries.push(parsed[0]);
                    } catch (e) { /* skip malformed entry */ }
                });
                return entries.map(entry => {
                    const e = {};
                    Object.keys(entry.entryTags).forEach(k => { e[k.toLowerCase()] = entry.entryTags[k]; });
                    let type = entry.entryType.toLowerCase();
                    if (type === 'article' && (e.journal || '').toLowerCase() === 'corr') type = 'misc';
                    const strip = s => (s || '').replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
                    const venue = type === 'article' ? e.journal
                        : (type === 'inproceedings' || type === 'incollection') ? e.booktitle
                        : type === 'book' ? e.publisher
                        : (e.howpublished || 'arXiv');
                    const doi = normalizeDoi(e.doi);
                    return {
                        id: 'bib:' + entry.citationKey,
                        type,
                        title: strip(e.title),
                        authors: strip(e.author).split(/\s+and\s+/),
                        venue: strip(venue),
                        year: e.year || '',
                        doi,
                        url: e.url || (doi ? `https://doi.org/${doi}` : ''),
                        source: 'snapshot'
                    };
                });
            });
    }

    // ---------- merge ----------

    function isExcluded(entry, exclude) {
        if ((exclude.types || []).includes(entry.rawType)) return true;
        if ((exclude.ids || []).includes(entry.id)) return true;
        if (entry.doi && (exclude.ids || []).includes('doi:' + entry.doi)) return true;
        return (exclude.titlePatterns || []).some(p => new RegExp(p, 'i').test(entry.title));
    }

    // Magazine columns (IEEE Software, ACM SIGSOFT SEN) are listed apart from journal articles
    const COLUMN_VENUES = /^(IEEE Softw(are|\.)?|.*SIGSOFT.*)$/i;

    function classifyColumn(entry) {
        const venue = (entry.venue || '').replace(/[{}]/g, '').trim();
        return entry.type === 'article' && COLUMN_VENUES.test(venue)
            ? Object.assign({}, entry, { type: 'column' })
            : entry;
    }

    function applyOverrides(entry, overrides) {
        const patch = overrides[entry.id] || (entry.doi && overrides['doi:' + entry.doi]);
        return withFreeCopy(classifyColumn(patch ? Object.assign({}, entry, patch) : entry));
    }

    // dblp links some papers (e.g. CEUR-WS workshop papers) straight to a free PDF
    function withFreeCopy(entry) {
        return !entry.pdf && /^https?:\/\/(www\.)?ceur-ws\.org\//i.test(entry.url || '')
            ? Object.assign({}, entry, { pdf: { url: entry.url, label: 'CEUR-WS' } })
            : entry;
    }

    function merge(dblpEntries, openAlexEntries, config) {
        const exclude = config.exclude || {};
        const overrides = config.overrides || {};
        let entries = dblpEntries.filter(e => !isExcluded(e, exclude));

        // Drop pre-prints that already have a peer-reviewed version
        const published = entries.filter(e => e.type !== 'misc');
        entries = entries.filter(e => e.type !== 'misc' || !published.some(p => similarTitles(p.title, e.title)));

        // dblp only provides the year, the DOI and the venue: borrow the full publication date,
        // citation links and open-access PDF from the matching OpenAlex work(s) (matched by DOI or title)
        entries = entries.map(e => {
            const matches = openAlexEntries.filter(w =>
                (e.doi && w.doi === e.doi) ||
                (Math.abs((Number(w.year) || 0) - (Number(e.year) || 0)) <= 1 && similarTitles(w.title, e.title)));
            if (!matches.length) return e;
            const dated = matches.find(w => w.date && w.year === e.year);
            const pdfs = matches.map(w => w.pdf).filter(Boolean).sort((a, b) => a.rank - b.rank);
            return Object.assign({}, e, {
                date: e.date || (dated ? dated.date : ''),
                pdf: pdfs[0] || null
            });
        });

        // Add OpenAlex works that dblp does not know about
        const knownDois = new Set(dblpEntries.map(e => e.doi).filter(Boolean));
        openAlexEntries.forEach(work => {
            // Only DOI-registered works published in a real venue are added as new entries
            if (!work.doi || work.repository || isExcluded(work, exclude) || knownDois.has(work.doi)) return;
            const duplicate = dblpEntries.concat(entries).some(e => similarTitles(e.title, work.title));
            if (duplicate) return;
            entries.push(work);
            knownDois.add(work.doi);
        });

        return entries.map(e => applyOverrides(e, overrides));
    }

    // Some free copies (e.g. UPCommons deposits) are indexed without being linked to the author profile,
    // so papers still lacking a copy are looked up by title. Datasets/software with the same title are ignored.
    function findMissingFreeCopies(entries) {
        return Promise.all(entries.map(entry => {
            if (entry.pdf) return entry;
            const url = `${OPENALEX_API}?search=${encodeURIComponent(entry.title)}&per_page=5` +
                '&select=title,publication_year,type,locations';
            return fetchJson(url).then(data => {
                const copies = data.results
                    .filter(w => !['dataset', 'software'].includes(w.type) && similarTitles(w.title, entry.title) &&
                        Math.abs((Number(w.publication_year) || 0) - (Number(entry.year) || 0)) <= 1)
                    .map(w => pickOpenAccess(w.locations))
                    .filter(copy => copy && copy.rank < 5)
                    .sort((a, b) => a.rank - b.rank);
                return copies.length ? Object.assign({}, entry, { pdf: copies[0] }) : entry;
            }).catch(() => entry);
        }));
    }

    function sortEntries(entries) {
        return entries.sort((a, b) =>
            (Number(b.year) || 0) - (Number(a.year) || 0) ||
            (b.date || '').localeCompare(a.date || '') ||
            TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) ||
            a.title.localeCompare(b.title));
    }

    // ---------- public API ----------

    function load() {
        if (pending) return pending;

        const cached = readCache();
        if (cached) {
            pending = Promise.resolve(cached);
            return pending;
        }

        pending = fetchJson(CONFIG_URL)
            .catch(() => ({ profiles: {}, exclude: {}, overrides: {} }))
            .then(config => {
                const profiles = config.profiles || {};
                const sources = [
                    profiles.dblp ? loadDblp(profiles.dblp) : Promise.resolve(null),
                    profiles.openalex ? loadOpenAlex(profiles.openalex) : Promise.resolve(null)
                ].map(p => p.catch(error => { console.warn('Publication source failed', error); return null; }));

                return Promise.all(sources).then(([dblp, openalex]) => {
                    if (!dblp && !openalex) {
                        return loadFallbackBib().then(entries => ({
                            entries: sortEntries(entries.map(classifyColumn)),
                            sources: { dblp: false, openalex: false },
                            fallback: true,
                            profiles
                        }));
                    }
                    const merged = merge(dblp || [], openalex || [], config);
                    // Only look for missing copies when OpenAlex is reachable
                    return (openalex ? findMissingFreeCopies(merged) : Promise.resolve(merged)).then(entries => {
                        const result = {
                            entries: sortEntries(entries),
                            sources: { dblp: !!dblp, openalex: !!openalex },
                            fallback: false,
                            profiles
                        };
                        if (dblp && openalex) writeCache(result);
                        return result;
                    });
                });
            })
            .catch(error => {
                pending = null;
                throw error;
            });

        return pending;
    }

    // Display metadata per publication type (shared by the Publications and Research Map pages)
    const TYPES = {
        article:       { icon: 'fa-newspaper',   label: 'Journal',      color: '#3498db' },
        inproceedings: { icon: 'fa-users',       label: 'Conference',   color: '#27ae60' },
        incollection:  { icon: 'fa-book-open',   label: 'Book Chapter', color: '#e67e22' },
        book:          { icon: 'fa-book',        label: 'Book',         color: '#8e44ad' },
        column:        { icon: 'fa-pen-nib',     label: 'Column',       color: '#d4a017' },
        misc:          { icon: 'fa-file-lines',  label: 'Pre-print',    color: '#c0392b' }
    };

    window.PublicationsData = { load, TYPES };
})();
