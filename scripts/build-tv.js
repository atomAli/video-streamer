/*
 * Build TV app files from the GitHub data sources.
 *
 * Inputs:
 *   - serials.json    (dict: show → {show_url, episodes:[{title,url,streams}]})
 *   - new-series.json (list: [{title, url, image, episodes:[...]}] - page 1 shows)
 *   - my-media.json   (list: downloaded episodes → library items)
 *   - movies.json     (dict: film → {movie_url, streams})
 *   - templates/*     (page skeletons + js/css; contain __CVP_*_INLINE_DATA__ tokens)
 *
 * Output (dist/tv/):
 *   - serial/index.html                   inline window.__CVP_SERIALS_INLINE__
 *   - new-series/index.html               inline new-series + my-media
 *   - my-library/index.html               inline window.__CVP_MY_MEDIA_INLINE__
 *   - film/index.html                     inline window.__CVP_FILMS_INLINE__
 *   - panel-data/serials.js, serials.json window.__CVP_SERIALS__ + raw json
 *   - panel-data/new-series.js/.json      window.__CVP_NEW_SERIES__ + raw json
 *   - panel-data/my-media.js/.json        window.__CVP_MY_MEDIA__ + raw json
 *   - panel-data/films.js,   films.json   window.__CVP_FILMS__ + raw json
 *   - api/download.php                    download queue endpoint
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'tv');

const SERIAL_TOKEN = '__CVP_SERIALS_INLINE_DATA__';
const NEW_SERIES_TOKEN = '__CVP_NEW_SERIES_INLINE_DATA__';
const MY_MEDIA_TOKEN = '__CVP_MY_MEDIA_INLINE_DATA__';
const FILM_TOKEN = '__CVP_FILMS_INLINE_DATA__';

function readJson(rel, fallback) {
    const file = path.join(ROOT, rel);
    if (fallback !== undefined && !fs.existsSync(file)) {
        return fallback;
    }
    const raw = fs.readFileSync(file, 'utf-8');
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

function fillTemplate(rel, replacements) {
    let tpl = fs.readFileSync(path.join(ROOT, 'templates', rel), 'utf-8');
    for (const [token, content] of Object.entries(replacements)) {
        if (!tpl.includes(token)) {
            throw new Error(`Template ${rel} is missing token ${token}`);
        }
        tpl = tpl.replace(token, content);
    }
    return tpl;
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
    const newSeries = readJson('new-series.json');
    const myMedia = readJson('my-media.json', []);
    const movies = readJson('movies.json');

    const serialShows = Object.keys(serials).length;
    const serialEps = Object.values(serials).reduce(
        (n, s) => n + (Array.isArray(s.episodes) ? s.episodes.length : 0), 0
    );
    const newSeriesCount = Array.isArray(newSeries) ? newSeries.length : 0;
    const newSeriesEps = Array.isArray(newSeries) ? newSeries.reduce(
        (n, s) => n + (Array.isArray(s.episodes) ? s.episodes.length : 0), 0
    ) : 0;
    const libraryCount = Array.isArray(myMedia) ? myMedia.length : 0;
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
    console.log(`Library: ${libraryCount} items`);
    console.log(`Movies:  ${filmCount} films`);

    const serialsPretty = pretty(serials);
    const newSeriesPretty = pretty(newSeries);
    const myMediaPretty = pretty(myMedia);
    const moviesPretty = pretty(movies);

    // Pages (inline data)
    write('serial/index.html', fillTemplate('serial_index.html', {
        [SERIAL_TOKEN]: forInline(serials)
    }));
    write('new-series/index.html', fillTemplate('new_series_index.html', {
        [NEW_SERIES_TOKEN]: forInline(newSeries),
        [MY_MEDIA_TOKEN]: forInline(myMedia)
    }));
    write('my-library/index.html', fillTemplate('my_library_index.html', {
        [MY_MEDIA_TOKEN]: forInline(myMedia)
    }));
    write('film/index.html', fillTemplate('film_index.html', {
        [FILM_TOKEN]: forInline(movies)
    }));

    // Panel data (raw pretty json + js global)
    write('panel-data/serials.js', 'window.__CVP_SERIALS__ = ' + serialsPretty);
    write('panel-data/serials.json', serialsPretty);
    write('panel-data/new-series.js', 'window.__CVP_NEW_SERIES__ = ' + newSeriesPretty);
    write('panel-data/new-series.json', newSeriesPretty);
    write('panel-data/my-media.js', 'window.__CVP_MY_MEDIA__ = ' + myMediaPretty);
    write('panel-data/my-media.json', myMediaPretty);
    write('panel-data/films.js', 'window.__CVP_FILMS__ = ' + moviesPretty);
    write('panel-data/films.json', moviesPretty);

    // Static pages/assets (menu + test page + sections)
    writeTemplate('index.html', 'index.html');
    writeTemplate('test/index.html', 'test_index.html');
    writeTemplate('js/test.js', 'test.js');
    writeTemplate('js/new-series.js', 'new-series.js');
    writeTemplate('js/my-library.js', 'my-library.js');
    writeTemplate('css/new-series.css', 'new-series.css');
    writeTemplate('api/download.php', 'api/download.php');

    console.log(`\nDone. Output: ${DIST}`);
}

main();
