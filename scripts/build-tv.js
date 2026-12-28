/*
 * Build TV app files from the GitHub data sources.
 *
 * Inputs:
 *   - serials.json    (dict: show → {show_url, episodes:[{title,url,streams}]})
 *   - new-series.json (list: [{title, url, image, episodes:[...]}] - page 1 shows)
 *   - movies.json     (dict: film → {movie_url, streams})
 *   - templates/*     (page skeletons + js/css; contain __CVP_*_INLINE_DATA__ tokens)
 *   - TV_DISPATCH_TOKEN env (optional): fine-grained GitHub token injected into
 *     js/tv-config.js for the download button (workflow_dispatch)
 *
 * Output (dist/tv/):
 *   - serial/index.html                   inline window.__CVP_SERIALS_INLINE__
 *   - new-series/index.html               inline window.__CVP_NEW_SERIES_INLINE__
 *   - my-library/index.html               (reads my-media.json at runtime)
 *   - film/index.html                     inline window.__CVP_FILMS_INLINE__
 *   - panel-data/serials.js, serials.json window.__CVP_SERIALS__ + raw json
 *   - panel-data/new-series.js/.json      window.__CVP_NEW_SERIES__ + raw json
 *   - panel-data/films.js,   films.json   window.__CVP_FILMS__ + raw json
 *   - js/tv-config.js                     dispatch token + repo/workflow
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'tv');

const SERIAL_TOKEN = '__CVP_SERIALS_INLINE_DATA__';
const NEW_SERIES_TOKEN = '__CVP_NEW_SERIES_INLINE_DATA__';
const NEW_SERIES_UPDATED_TOKEN = '__CVP_NEW_SERIES_UPDATED_AT_DATA__';
const FILM_TOKEN = '__CVP_FILMS_INLINE_DATA__';
const DISPATCH_TOKEN = '__CVP_TV_DISPATCH_TOKEN__';

function readJson(rel) {
    const raw = fs.readFileSync(path.join(ROOT, rel), 'utf-8');
    return JSON.parse(raw);
}

function pretty(obj) {
    return JSON.stringify(obj, null, 2) + '\n';
}

// Inline data is embedded minified (matching the host's current pages).
// Escape "</script" so inline data can never break out of its <script> block;
// "\/" is valid JSON (equal to "/") so it round-trips cleanly.
function forInline(obj) {
    return JSON.stringify(obj).replace(/<\//g, '<\\/');
}

function fillTemplate(rel, token, content) {
    let tpl = fs.readFileSync(path.join(ROOT, 'templates', rel), 'utf-8');
    if (!tpl.includes(token)) {
        throw new Error(`Template ${rel} is missing token ${token}`);
    }
    return tpl.replace(token, content);
}

function write(rel, content) {
    const dst = path.join(DIST, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content, 'utf-8');
    console.log(`  wrote dist/tv/${rel} (${Buffer.byteLength(content, 'utf-8')} bytes)`);
}

function writeTemplate(rel, templateRel) {
    write(rel, fs.readFileSync(path.join(ROOT, 'templates', templateRel), 'utf-8'));
}

function main() {
    const serials = readJson('serials.json');
    const newSeriesRaw = readJson('new-series.json');
    const movies = readJson('movies.json');

    /* new-series.json is {updated_at, shows:[...]} (older files were a plain array) */
    const newSeries = Array.isArray(newSeriesRaw)
        ? newSeriesRaw
        : (newSeriesRaw && Array.isArray(newSeriesRaw.shows) ? newSeriesRaw.shows : []);
    const newSeriesUpdatedAt = (!Array.isArray(newSeriesRaw) && newSeriesRaw && newSeriesRaw.updated_at)
        ? newSeriesRaw.updated_at : '';

    const serialShows = Object.keys(serials).length;
    const serialEps = Object.values(serials).reduce(
        (n, s) => n + (Array.isArray(s.episodes) ? s.episodes.length : 0), 0
    );
    const newSeriesCount = Array.isArray(newSeries) ? newSeries.length : 0;
    const newSeriesEps = Array.isArray(newSeries) ? newSeries.reduce(
        (n, s) => n + (Array.isArray(s.episodes) ? s.episodes.length : 0), 0
    ) : 0;
    const filmCount = Object.keys(movies).length;
    if (serialShows === 0 || serialEps === 0) {
        throw new Error(
            `Refusing to build: serials.json has ${serialShows} shows / ${serialEps} episodes. ` +
            'Deploying this would blank the series list.');
    }
    if (newSeriesCount === 0 || newSeriesEps === 0) {
        throw new Error(
            `Refusing to build: new-series.json has ${newSeriesCount} shows / ${newSeriesEps} episodes. ` +
            'Deploying this would blank the new series list.');
    }
    if (filmCount === 0) {
        throw new Error('Refusing to build: movies.json is empty.');
    }

    console.log(`Serials: ${serialShows} shows / ${serialEps} episodes`);
    console.log(`New series: ${newSeriesCount} shows / ${newSeriesEps} episodes`);
    console.log(`Movies:  ${filmCount} films`);

    const serialsPretty = pretty(serials);
    const newSeriesPretty = pretty(newSeries);
    const moviesPretty = pretty(movies);

    // Pages (inline data)
    write('serial/index.html', fillTemplate('serial_index.html', SERIAL_TOKEN, forInline(serials)));
    let newSeriesHtml = fillTemplate('new_series_index.html', NEW_SERIES_TOKEN, forInline(newSeries));
    if (!newSeriesHtml.includes(NEW_SERIES_UPDATED_TOKEN)) {
        throw new Error(`Template new_series_index.html is missing token ${NEW_SERIES_UPDATED_TOKEN}`);
    }
    newSeriesHtml = newSeriesHtml.replace(NEW_SERIES_UPDATED_TOKEN, JSON.stringify(newSeriesUpdatedAt));
    write('new-series/index.html', newSeriesHtml);
    writeTemplate('my-library/index.html', 'my_library_index.html');
    write('film/index.html', fillTemplate('film_index.html', FILM_TOKEN, forInline(movies)));

    // Panel data (raw pretty json + js global)
    write('panel-data/serials.js', 'window.__CVP_SERIALS__ = ' + serialsPretty);
    write('panel-data/serials.json', serialsPretty);
    write('panel-data/new-series.js', 'window.__CVP_NEW_SERIES__ = ' + newSeriesPretty);
    write('panel-data/new-series.json', newSeriesPretty);
    write('panel-data/films.js', 'window.__CVP_FILMS__ = ' + moviesPretty);
    write('panel-data/films.json', moviesPretty);

    // Static pages/assets (menu + test page + sections)
    writeTemplate('index.html', 'index.html');
    writeTemplate('test/index.html', 'test_index.html');
    writeTemplate('js/test.js', 'test.js');
    writeTemplate('js/new-series.js', 'new-series.js');
    writeTemplate('js/my-library.js', 'my-library.js');
    writeTemplate('css/new-series.css', 'new-series.css');

    // Runtime config: download button dispatches the GitHub Actions workflow
    const token = process.env.TV_DISPATCH_TOKEN || '';
    const tvConfig = fillTemplate('tv-config.js', DISPATCH_TOKEN, JSON.stringify(token));
    write('js/tv-config.js', tvConfig);
    console.log(`Download dispatch token: ${token ? 'configured' : 'EMPTY (set TV_DISPATCH_TOKEN)'}`);

    console.log(`\nDone. Output: ${DIST}`);
}

main();
