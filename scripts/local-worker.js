/*
 * Local TV download worker (runs on the Mac, not on GitHub Actions).
 *
 * The "دانلود" button dispatches process-downloads.yml. That workflow is now a
 * fast no-op whose run name carries the stream url ("tv-dl <url>"), so no
 * GitHub Actions minutes are spent on downloading/transcoding/uploading.
 *
 * This worker polls recent workflow_dispatch runs with `gh`, and for every new
 * "tv-dl" run does the work locally (much faster than a GitHub runner):
 *   1. skip if the episode is already in my-media.json
 *   2. download the stream with curl
 *   3. transcode to the test-stream specs (720p H.264 High@4.1, AAC 48k
 *      stereo, faststart MP4, ~1.2 Mbps)
 *   4. upload to /public_html/tv/media/<id>.mp4 on the host (FTPS, resumable)
 *   5. add the streamable URL to /public_html/tv/my-media.json
 *
 * Setup: put FTP_HOST, FTP_USER, FTP_PASSWORD, FTP_PORT in .env.local
 * Run:   node scripts/local-worker.js
 */

const { Client } = require('basic-ftp');
const { PassThrough, Readable } = require('stream');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const BASE = '/public_html/tv';
const MEDIA_DIR = `${BASE}/media`;
const LIBRARY_PATH = `${BASE}/my-media.json`;
const MEDIA_BASE = (process.env.MEDIA_BASE_URL || 'https://dl.shik.app/tv/media').replace(/\/+$/, '');
const PUBLIC_TV = (process.env.TV_PUBLIC_URL || 'https://dl.shik.app/tv').replace(/\/+$/, '');
const REPO = 'atomAli/video-streamer';
const RUN_PREFIX = 'tv-dl ';
const POLL_MS = 15000;
const ALLOWED_HOSTS = ['stream.farsicdn.co', 'ispanechannel.it.com'];
const STATE_FILE = path.join(os.homedir(), '.tv-local-worker-state.json');

function loadEnv() {
    const file = path.join(REPO_ROOT, '.env.local');
    if (!fs.existsSync(file)) { return; }
    for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
        if (m && !process.env[m[1]]) {
            process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
        }
    }
}

function md5(text) {
    return crypto.createHash('md5').update(text).digest('hex');
}

function ghApi(endpoint) {
    return JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 }));
}

function fetchJson(url) {
    const text = execFileSync('curl', ['-sS', '-L', '--fail', '--max-time', '20', url], { encoding: 'utf-8' });
    return JSON.parse(text);
}

function connectFtp() {
    const client = new Client(120000);
    /* Same explicit-TLS access as scripts/process-downloads.js */
    return client.access({
        host: process.env.FTP_HOST,
        user: process.env.FTP_USER,
        password: process.env.FTP_PASSWORD,
        port: parseInt(process.env.FTP_PORT || '21', 10),
        secure: true,
        secureOptions: { rejectUnauthorized: false }
    }).then(() => client);
}

async function ftpReadText(client, remotePath) {
    const pt = new PassThrough();
    const chunks = [];
    pt.on('data', (c) => chunks.push(c));
    await client.downloadTo(pt, remotePath);
    return Buffer.concat(chunks).toString('utf-8');
}

async function ftpWriteText(client, remotePath, text) {
    await client.ensureDir(path.posix.dirname(remotePath));
    await client.uploadFrom(Readable.from([Buffer.from(text, 'utf-8')]), remotePath);
}

function isAllowedUrl(url) {
    let u;
    try { u = new URL(url); } catch (e) { return false; }
    return u.protocol === 'https:' &&
        ALLOWED_HOSTS.indexOf(u.hostname.toLowerCase()) !== -1 &&
        /\.mp4$/i.test(u.pathname);
}

function run(cmd, args, timeout) {
    execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], timeout, maxBuffer: 8 * 1024 * 1024 });
}

function ffmpegArgs(src, out) {
    /* Same specs as the test stream and scripts/process-downloads.js */
    return [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', src,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'libx264', '-preset', 'veryfast',
        '-profile:v', 'high', '-level', '4.1',
        '-pix_fmt', 'yuv420p', '-vf', 'scale=-2:720',
        '-b:v', '1200k', '-maxrate', '1500k', '-bufsize', '2400k',
        '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart',
        out
    ];
}

function downloadAndTranscode(job, tmpDir) {
    const src = path.join(tmpDir, job.id + '.src.mp4');
    const out = path.join(tmpDir, job.id + '.mp4');
    console.log(`Downloading ${job.url}`);
    run('curl', ['-L', '--fail', '--retry', '3', '--retry-delay', '5', '-sS', '-o', src, job.url], 45 * 60 * 1000);
    const srcSize = fs.statSync(src).size;
    if (srcSize < 1000000) { throw new Error(`source too small (${srcSize} bytes)`); }
    console.log(`Downloaded ${(srcSize / 1048576).toFixed(1)} MB, transcoding to 720p...`);
    run('ffmpeg', ffmpegArgs(src, out), 120 * 60 * 1000);
    fs.unlinkSync(src);
    const outSize = fs.statSync(out).size;
    if (outSize < 500000) { throw new Error(`transcoded file too small (${outSize} bytes)`); }
    console.log(`Transcoded to ${(outSize / 1048576).toFixed(1)} MB`);
    return { out, outSize };
}

async function readLibrary(client) {
    try {
        const raw = await ftpReadText(client, LIBRARY_PATH);
        const data = JSON.parse(raw);
        return Array.isArray(data) ? data : [];
    } catch (e) {
        console.log(`No readable my-media.json yet (${e.message})`);
        return [];
    }
}

async function uploadFileResumable(job, out) {
    const remote = `${MEDIA_DIR}/${job.id}.mp4`;
    const part = `${MEDIA_DIR}/${job.id}.part`;
    const total = fs.statSync(out).size;
    console.log(`Uploading ${(total / 1048576).toFixed(1)} MB to ${remote} ...`);
    const started = Date.now();
    for (let attempt = 1; attempt <= 20; attempt++) {
        let client;
        try {
            client = await connectFtp();
            await client.ensureDir(MEDIA_DIR);
            if (attempt === 1) { await client.remove(part, true); }
            let remoteSize = 0;
            try {
                const s = await client.size(part);
                if (typeof s === 'number' && s >= 0 && s <= total) { remoteSize = s; }
            } catch (e) {
                if (!/550|no such file/i.test(String(e.message))) { throw e; }
            }
            if (remoteSize < total) {
                if (remoteSize > 0) {
                    console.log(`Resuming upload at ${(remoteSize / 1048576).toFixed(1)} MB (attempt ${attempt})`);
                    await client.appendFrom(fs.createReadStream(out, { start: remoteSize }), part);
                } else {
                    await client.uploadFrom(fs.createReadStream(out), part);
                }
            }
            let remoteAfter = 0;
            try { remoteAfter = await client.size(part); } catch (e) { remoteAfter = 0; }
            if (remoteAfter >= total) {
                await client.remove(remote, true);
                await client.rename(part, remote);
                client.close();
                const secs = (Date.now() - started) / 1000;
                console.log(`Upload complete (${remoteAfter} bytes in ${secs.toFixed(0)}s)`);
                return;
            }
            console.log(`Upload ended early at ${remoteAfter} of ${total} bytes; continuing...`);
            client.close();
        } catch (e) {
            console.error(`Upload attempt ${attempt} interrupted: ${e.message}`);
            if (client) { try { client.close(); } catch (err) { /* noop */ } }
            await new Promise((r) => setTimeout(r, 3000));
        }
    }
    throw new Error('Upload failed after retries');
}

async function registerInLibrary(job, outSize) {
    const client = await connectFtp();
    try {
        const library = (await readLibrary(client)).filter((it) => it && it.id !== job.id);
        library.unshift({
            id: job.id,
            source: job.url,
            url: `${MEDIA_BASE}/${job.id}.mp4`,
            show: job.show,
            episode: job.episode,
            size_bytes: outSize,
            added_at: new Date().toISOString()
        });
        await ftpWriteText(client, LIBRARY_PATH, JSON.stringify(library, null, 2) + '\n');
        console.log(`Updated ${LIBRARY_PATH}: ${library.length} items`);
        console.log(`Added to library: ${MEDIA_BASE}/${job.id}.mp4`);
    } finally {
        client.close();
    }
}

function findMetadata(url) {
    let shows = null;
    try {
        shows = fetchJson(`${PUBLIC_TV}/new-series.json`);
    } catch (e) {
        try {
            shows = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'new-series.json'), 'utf-8'));
        } catch (e2) {
            return { show: '', episode: '' };
        }
    }
    for (const s of Array.isArray(shows) ? shows : []) {
        for (const ep of (s.episodes || [])) {
            if ((ep.streams || []).indexOf(url) !== -1) {
                return { show: s.title || '', episode: ep.title || '' };
            }
        }
    }
    return { show: '', episode: '' };
}

async function processJob(url) {
    const id = md5(url);
    const meta = findMetadata(url);
    const job = {
        id,
        url,
        show: meta.show,
        episode: meta.episode || decodeURIComponent(url.split('/').pop().replace(/\.mp4$/i, ''))
    };
    console.log(`[${new Date().toISOString()}] Job ${id}: ${job.show} - ${job.episode}`);

    let client = await connectFtp();
    try {
        const library = await readLibrary(client);
        const existing = library.find((it) => it && it.id === id);
        if (existing && existing.url) {
            console.log(`Already in library: ${existing.url}`);
            return;
        }
    } finally {
        client.close();
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-dl-'));
    try {
        const { out, outSize } = downloadAndTranscode(job, tmpDir);
        await uploadFileResumable(job, out);
        await registerInLibrary(job, outSize);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

function readState() {
    try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8')); } catch (e) { return { lastRunId: 0, seen: [] }; }
}

function writeState(state) {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function poll(state) {
    const data = ghApi(`repos/${REPO}/actions/workflows/process-downloads.yml/runs?event=workflow_dispatch&per_page=30`);
    const runs = (data.workflow_runs || []).slice().sort((a, b) => a.id - b.id);
    if (!state.lastRunId) {
        /* First start: remember where we are so old runs are not replayed. */
        state.lastRunId = runs.reduce((m, r) => Math.max(m, r.id), 0);
        writeState(state);
    }
    for (const r of runs) {
        if (r.id <= state.lastRunId) { continue; }
        state.lastRunId = r.id;
        writeState(state);
        if (r.status !== 'completed') { continue; }
        const title = String(r.display_title || '');
        if (title.indexOf(RUN_PREFIX) !== 0) { continue; }
        const url = title.slice(RUN_PREFIX.length).trim();
        if (!isAllowedUrl(url)) {
            console.error(`Skipping run ${r.id}: not an allowed .mp4 url: ${url}`);
            continue;
        }
        try {
            await processJob(url);
        } catch (e) {
            console.error(`Job failed for ${url}:`, e);
        }
    }
}

async function main() {
    loadEnv();
    if (!process.env.FTP_HOST || !process.env.FTP_USER || !process.env.FTP_PASSWORD) {
        throw new Error('FTP_HOST / FTP_USER / FTP_PASSWORD missing: put them in .env.local (repo root)');
    }
    const state = readState();
    console.log(`TV local worker started (repo ${REPO}, state ${STATE_FILE})`);
    let busy = false;
    const tick = async () => {
        if (busy) { return; }
        busy = true;
        try { await poll(state); } catch (e) { console.error(`Poll error: ${e.message}`); }
        busy = false;
    };
    await tick();
    setInterval(tick, POLL_MS);
}

main().catch((e) => {
    console.error('Worker failed:', e.message);
    process.exit(1);
});
