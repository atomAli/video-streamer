/*
 * Download, transcode and publish a TV episode requested from the TV app.
 *
 * The "دانلود" button on the "سریال های جدید" page calls the GitHub API
 * (workflow_dispatch) for this workflow with inputs:
 *   DISPATCH_URL      direct .mp4 stream url (required)
 *   DISPATCH_SHOW     show title
 *   DISPATCH_EPISODE  episode title
 *
 * Steps:
 *   1. skip if the episode is already in the library
 *   2. download the stream                      (status: downloading)
 *   3. transcode to a TV-friendly 480p MP4    (status: transcoding)
 *      480p H.264 High@3.1 + AAC LC 48k stereo, ~0.7 Mbps, faststart MP4
 *   4. upload it to /public_html/tv/media/<id>.mp4 over FTPS  (status: uploading)
 *   5. add the streamable URL to /public_html/tv/my-media.json
 *      ("فیلم و سریال های من" page reads it)
 *
 * Progress is published to /public_html/tv/download-status.json so the
 * "فیلم و سریال های من" page can show what is downloading and how long it
 * has left. The status file never holds the password or stream url.
 */

const { Client } = require('basic-ftp');
const { PassThrough, Readable } = require('stream');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

/* Live docroot of dl.shik.app/tv/ on the ParsPack download host */
const BASE = '/public_html/tv';
const MEDIA_DIR = `${BASE}/media`;
const LIBRARY_PATH = `${BASE}/my-media.json`;
const FOLLOWS_PATH = `${BASE}/follows.json`;
const STATUS_PATH = `${BASE}/download-status.json`;

/* Public URL of the media files (keep in sync with MEDIA_BASE in templates/new-series.js) */
const MEDIA_BASE = (process.env.MEDIA_BASE_URL || 'https://dl.shik.app/tv/media').replace(/\/+$/, '');

const ALLOWED_HOSTS = ['stream.farsicdn.co', 'ispanechannel.it.com'];
const STATUS_MAX_AGE_MS = 10 * 60 * 1000;

/* The child process currently running (curl / ffmpeg / yt-dlp), killed on cancel. */
let currentChild = null;
/* The StatusReporter of the running job, so a cancel signal can clear its status. */
let activeReporter = null;
let cancelling = false;

function md5(text) {
    return crypto.createHash('md5').update(text).digest('hex');
}

function connectFtp(timeoutMs) {
    const client = new Client(timeoutMs || 180000);
    client.ftp.verbose = false;
    /* The host needs explicit TLS: plain FTP data connections stall after the
       first packet from GitHub Actions runners. */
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

const YOUTUBE_HOSTS = ['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be'];

function parseYoutubeId(url) {
    let u;
    try { u = new URL(url); } catch (e) { return null; }
    const host = u.hostname.toLowerCase();
    if (YOUTUBE_HOSTS.indexOf(host) === -1) { return null; }
    if (host === 'youtu.be') {
        const m = u.pathname.match(/^\/([\w-]{6,})/);
        return m ? m[1] : null;
    }
    const m = u.pathname.match(/^\/(?:embed|shorts|v)\/([\w-]{6,})/);
    if (m) { return m[1]; }
    const v = u.searchParams.get('v');
    return (v && /^[\w-]{6,}$/.test(v)) ? v : null;
}

function isAllowedUrl(url) {
    let u;
    try {
        u = new URL(url);
    } catch (e) {
        return false;
    }
    if (parseYoutubeId(url)) {
        return true;
    }
    return u.protocol === 'https:' &&
        ALLOWED_HOSTS.indexOf(u.hostname.toLowerCase()) !== -1 &&
        /\.mp4$/i.test(u.pathname);
}

/* ------------------------------------------------------------------ */
/* Progress status on the host (download-status.json)                  */
/* ------------------------------------------------------------------ */

class StatusReporter {
    constructor(job) {
        this.job = job;
        this.item = {
            id: job.id,
            source: job.url,
            show: job.show,
            episode: job.episode,
            stage: 'queued',
            progress: 0,
            eta_seconds: null,
            message: ''
        };
        this.client = null;
        this.timer = null;
        this.writing = false;
        this.dirty = false;
    }

    set(patch) {
        Object.assign(this.item, patch || {});
        this.item.updated_at = new Date().toISOString();
        this.schedule();
    }

    schedule() {
        this.dirty = true;
        if (this.writing || this.timer) { return; }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.run();
        }, 50);
    }

    async run() {
        if (this.writing) { return; }
        this.writing = true;
        while (this.dirty) {
            this.dirty = false;
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    await this.writeNow();
                    break;
                } catch (e) {
                    console.error('status update failed:', e.message);
                    if (this.client) {
                        try { this.client.close(); } catch (err) { /* noop */ }
                        this.client = null;
                    }
                    await new Promise((r) => setTimeout(r, 400 * attempt));
                }
            }
        }
        this.writing = false;
    }

    async flush() {
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        this.dirty = true;
        let guard = 0;
        while (this.writing && guard++ < 100) {
            await new Promise((r) => setTimeout(r, 100));
        }
        await this.run();
    }

    async writeNow() {
        if (!this.client || this.client.closed) {
            this.client = await connectFtp(30000);
        }
        let items = [];
        try {
            const parsed = JSON.parse(await ftpReadText(this.client, STATUS_PATH));
            if (parsed && Array.isArray(parsed.items)) { items = parsed.items; }
        } catch (e) { /* no status file yet */ }

        const now = Date.now();
        items = items.filter((it) =>
            it && it.id && it.id !== this.job.id &&
            (!it.updated_at || (now - Date.parse(it.updated_at)) < STATUS_MAX_AGE_MS)
        );
        if (this.item.stage !== 'done' && this.item.stage !== 'cancelled') { items.push(this.item); }

        const out = { updated_at: new Date(now).toISOString(), items };
        const text = JSON.stringify(out, null, 2) + '\n';
        await this.client.uploadFrom(Readable.from([Buffer.from(text, 'utf-8')]), STATUS_PATH);
    }

    close() {
        if (this.timer) { clearTimeout(this.timer); this.timer = null; }
        if (this.client) {
            try { this.client.close(); } catch (e) { /* noop */ }
            this.client = null;
        }
    }
}

/* ------------------------------------------------------------------ */
/* Download + transcode with progress                                  */
/* ------------------------------------------------------------------ */

function getRemoteSize(url) {
    return new Promise((resolve) => {
        let u;
        try { u = new URL(url); } catch (e) { resolve(null); return; }
        const req = https.request({
            method: 'HEAD',
            hostname: u.hostname,
            path: u.pathname + u.search,
            headers: { 'User-Agent': 'Mozilla/5.0' },
            timeout: 15000
        }, (res) => {
            const len = parseInt(res.headers['content-length'] || '', 10);
            res.resume();
            resolve(Number.isFinite(len) && len > 0 ? len : null);
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
        req.end();
    });
}

function spawnAndWait(cmd, args, opts) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, opts);
        currentChild = child;
        child.on('error', reject);
        child.on('close', (code, signal) => {
            if (currentChild === child) { currentChild = null; }
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`${cmd} exited with code ${code}${signal ? ' (' + signal + ')' : ''}`));
            }
        });
    });
}

function spawnYtDlp(args, onLine) {
    return new Promise((resolve, reject) => {
        let fellBack = false;
        const start = (cmd, fullArgs) => {
            const child = spawn(cmd, fullArgs, { stdio: ['ignore', 'pipe', 'inherit'] });
            currentChild = child;
            let buf = '';
            child.on('error', (err) => {
                if (currentChild === child) { currentChild = null; }
                if (!fellBack && cmd === 'yt-dlp' && err && err.code === 'ENOENT') {
                    fellBack = true;
                    start('python3', ['-m', 'yt_dlp'].concat(args));
                    return;
                }
                reject(err);
            });
            child.stdout.on('data', (chunk) => {
                if (!onLine) { return; }
                buf += chunk.toString();
                let idx;
                while ((idx = buf.indexOf('\n')) !== -1) {
                    onLine(buf.slice(0, idx).trim());
                    buf = buf.slice(idx + 1);
                }
            });
            child.on('close', (code) => {
                if (currentChild === child) { currentChild = null; }
                if (fellBack && cmd === 'yt-dlp') { return; }
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`yt-dlp exited with code ${code}`));
                }
            });
        };
        start('yt-dlp', args);
    });
}

async function downloadYoutubeSource(job, src, reporter) {
    const videoId = parseYoutubeId(job.url);
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
    console.log(`Downloading from YouTube: ${watchUrl}`);
    reporter.set({ stage: 'downloading', progress: 0, eta_seconds: null });

    const args = [
        '--no-playlist', '--no-warnings', '--newline',
        /* mweb + the bgutil POT provider plugin handles YouTube's bot/PO-token checks */
        '--extractor-args', 'youtube:player_client=mweb',
        '-f', 'bv*[height<=480]+ba/b[height<=480]/b',
        '--merge-output-format', 'mp4',
        '-o', src,
        watchUrl
    ];
    /* yt-dlp needs a JS runtime (node) to solve YouTube's n challenge */
    const nodeBin = process.env.YTDLP_NODE || '/opt/homebrew/bin/node';
    if (fs.existsSync(nodeBin)) {
        args.unshift('--js-runtimes', 'node:' + nodeBin);
    }
    await spawnYtDlp(args, (line) => {
        const m = line.match(/^\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (!m) { return; }
        reporter.set({
            stage: 'downloading',
            progress: Math.min(99, Math.floor(parseFloat(m[1]))),
            eta_seconds: null
        });
    });

    const srcSize = fs.statSync(src).size;
    if (srcSize < 100000) {
        throw new Error(`youtube source too small (${srcSize} bytes)`);
    }
    console.log(`Downloaded ${(srcSize / 1048576).toFixed(1)} MB`);
    return srcSize;
}

async function downloadSource(job, src, reporter) {
    if (parseYoutubeId(job.url)) {
        return downloadYoutubeSource(job, src, reporter);
    }
    const total = await getRemoteSize(job.url);
    console.log(`Downloading ${job.url} (size: ${total || 'unknown'})`);
    reporter.set({ stage: 'downloading', progress: 0, eta_seconds: null });

    const started = Date.now();
    const timer = setInterval(() => {
        if (!total) { return; }
        let size = 0;
        try { size = fs.statSync(src).size; } catch (e) { size = 0; }
        const elapsed = (Date.now() - started) / 1000;
        const speed = elapsed > 0 ? size / elapsed : 0;
        reporter.set({
            stage: 'downloading',
            progress: Math.min(99, Math.floor(size / total * 100)),
            eta_seconds: speed > 0 ? Math.round((total - size) / speed) : null
        });
    }, 4000);

    try {
        await spawnAndWait(
            'curl',
            ['-L', '--fail', '--retry', '3', '--retry-delay', '5', '-sS', '-o', src, job.url],
            { stdio: ['ignore', 'ignore', 'inherit'] }
        );
    } finally {
        clearInterval(timer);
    }

    const srcSize = fs.statSync(src).size;
    if (srcSize < 1000000) {
        throw new Error(`source too small (${srcSize} bytes)`);
    }
    console.log(`Downloaded ${(srcSize / 1048576).toFixed(1)} MB`);
    return srcSize;
}

function probeDuration(file) {
    try {
        const out = execFileSync(
            'ffprobe',
            ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
            { encoding: 'utf-8' }
        );
        const d = parseFloat(String(out).trim());
        return Number.isFinite(d) && d > 0 ? d : 0;
    } catch (e) {
        return 0;
    }
}

async function transcodeSource(src, out, reporter) {
    const duration = probeDuration(src);
    console.log(`Transcoding to 480p (source duration ${duration.toFixed(1)}s)...`);
    reporter.set({ stage: 'transcoding', progress: 0, eta_seconds: null });

    /* 480p keeps the file small so uploads finish faster on the slow host link */
    const args = [
        '-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-nostats',
        '-progress', 'pipe:1',
        '-i', src,
        '-map', '0:v:0', '-map', '0:a:0?',
        '-c:v', 'libx264', '-preset', 'veryfast',
        '-profile:v', 'high', '-level', '3.1',
        '-pix_fmt', 'yuv420p', '-vf', 'scale=-2:480',
        '-b:v', '700k', '-maxrate', '900k', '-bufsize', '1600k',
        '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart',
        out
    ];

    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'inherit'] });
    currentChild = child;
    let buf = '';
    let lastReport = 0;
    const started = Date.now();
    child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            const m = line.match(/^out_time_us=(\d+)/);
            if (!m || !duration) { continue; }
            const seconds = parseInt(m[1], 10) / 1000000;
            const now = Date.now();
            if (now - lastReport < 4000) { continue; }
            lastReport = now;
            const done = Math.min(duration, Math.max(0, seconds));
            const elapsed = (now - started) / 1000;
            reporter.set({
                stage: 'transcoding',
                progress: Math.min(99, Math.floor(done / duration * 100)),
                eta_seconds: done > 1 ? Math.round(elapsed / done * (duration - done)) : null
            });
        }
    });

    await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => {
            if (currentChild === child) { currentChild = null; }
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`ffmpeg exited with code ${code}`));
            }
        });
    });

    const outSize = fs.statSync(out).size;
    if (outSize < 500000) {
        throw new Error(`transcoded file too small (${outSize} bytes)`);
    }
    console.log(`Transcoded to ${(outSize / 1048576).toFixed(1)} MB`);
    return outSize;
}

function downloadAndTranscode(job, tmpDir, reporter) {
    const src = path.join(tmpDir, job.id + '.src.mp4');
    const out = path.join(tmpDir, job.id + '.mp4');
    return (async () => {
        await downloadSource(job, src, reporter);
        const outSize = await transcodeSource(src, out, reporter);
        fs.unlinkSync(src);
        return { out, outSize };
    })();
}

/* ------------------------------------------------------------------ */
/* Upload (resumable) + library registration                           */
/* ------------------------------------------------------------------ */

/* A read stream that reports how many bytes have been read, for progress. */
function progressStream(file, start, onBytes) {
    const out = new PassThrough();
    const src = fs.createReadStream(file, { start });
    src.on('data', (chunk) => {
        const ok = out.write(chunk);
        onBytes(start + src.bytesRead);
        if (!ok) {
            src.pause();
            out.once('drain', () => src.resume());
        }
    });
    src.on('end', () => out.end());
    src.on('error', (err) => out.destroy(err));
    return out;
}

/*
 * Upload the file in resumable form: the link to the host is slow and the
 * server resets long transfers, so we upload to <id>.part and every attempt
 * appends from whatever the server already has (APPE), then rename to <id>.mp4.
 */
async function uploadFileResumable(job, out, reporter) {
    const remote = `${MEDIA_DIR}/${job.id}.mp4`;
    const part = `${MEDIA_DIR}/${job.id}.part`;
    const total = fs.statSync(out).size;
    console.log(`Uploading ${(total / 1048576).toFixed(1)} MB to ${remote} ...`);
    reporter.set({ stage: 'uploading', progress: 0, eta_seconds: null });

    for (let attempt = 1; attempt <= 20; attempt++) {
        let client;
        try {
            client = await connectFtp();
            await client.ensureDir(MEDIA_DIR);

            if (attempt === 1) {
                await client.remove(part, true);
            }

            let remoteSize = 0;
            try {
                const s = await client.size(part);
                if (typeof s === 'number' && s >= 0 && s <= total) { remoteSize = s; }
            } catch (e) {
                if (!/550|no such file/i.test(String(e.message))) { throw e; }
            }

            if (remoteSize < total) {
                let lastT = Date.now();
                let lastPos = remoteSize;
                const onBytes = (pos) => {
                    const now = Date.now();
                    if (now - lastT < 4000) { return; }
                    const speed = (pos - lastPos) / ((now - lastT) / 1000);
                    lastT = now;
                    lastPos = pos;
                    reporter.set({
                        stage: 'uploading',
                        progress: Math.min(99, Math.floor(pos / total * 100)),
                        eta_seconds: speed > 0.5 ? Math.round((total - pos) / speed) : null
                    });
                };
                if (remoteSize > 0) {
                    console.log(`Resuming upload at ${(remoteSize / 1048576).toFixed(1)} MB (attempt ${attempt})`);
                    await client.appendFrom(progressStream(out, remoteSize, onBytes), part);
                } else {
                    await client.uploadFrom(progressStream(out, 0, onBytes), part);
                }
            }

            let remoteAfter = 0;
            try {
                remoteAfter = await client.size(part);
            } catch (e) {
                remoteAfter = 0;
            }
            if (remoteAfter >= total) {
                await client.remove(remote, true);
                await client.rename(part, remote);
                client.close();
                console.log(`Upload complete (${remoteAfter} bytes)`);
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

async function registerInLibrary(job, outSize) {
    const client = await connectFtp();
    try {
        const library = (await readLibrary(client)).filter((it) => it && it.id !== job.id);
        const entry = {
            id: job.id,
            source: job.url,
            url: `${MEDIA_BASE}/${job.id}.mp4`,
            show: job.show,
            episode: job.episode,
            size_bytes: outSize,
            added_at: new Date().toISOString()
        };
        if (job.auto) { entry.auto = true; }
        library.unshift(entry);
        await ftpWriteText(client, LIBRARY_PATH, JSON.stringify(library, null, 2) + '\n');
        console.log(`Updated ${LIBRARY_PATH}: ${library.length} items`);
        console.log(`Added to library: ${MEDIA_BASE}/${job.id}.mp4`);
    } finally {
        client.close();
    }
}

/* ------------------------------------------------------------------ */

/* Remove an item from the library and delete its media files. */
async function deleteMedia(id) {
    const client = await connectFtp();
    try {
        const library = await readLibrary(client);
        const remaining = library.filter((it) => it && it.id !== id);
        if (remaining.length !== library.length) {
            await ftpWriteText(client, LIBRARY_PATH, JSON.stringify(remaining, null, 2) + '\n');
            console.log(`Removed ${id} from ${LIBRARY_PATH}: ${remaining.length} items left`);
        } else {
            console.log(`Not in ${LIBRARY_PATH}: ${id}`);
        }
        for (const remote of [`${MEDIA_DIR}/${id}.mp4`, `${MEDIA_DIR}/${id}.part`]) {
            try {
                await client.remove(remote);
                console.log(`Removed ${remote}`);
            } catch (e) {
                console.log(`Could not remove ${remote}: ${e.message}`);
            }
        }
    } finally {
        client.close();
    }
}

/* ------------------------------------------------------------------ */
/* Followed series (follows.json on the host)                          */
/* ------------------------------------------------------------------ */

function normUrl(u) {
    return String(u || '').trim().replace(/\/+$/, '');
}

function readNewSeriesShows() {
    const file = path.join(__dirname, '..', 'new-series.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (Array.isArray(raw)) { return raw; }
    return (raw && Array.isArray(raw.shows)) ? raw.shows : [];
}

async function readFollows(client) {
    try {
        const raw = await ftpReadText(client, FOLLOWS_PATH);
        const data = JSON.parse(raw);
        return (data && Array.isArray(data.shows)) ? data.shows : [];
    } catch (e) {
        return [];
    }
}

async function writeFollows(client, shows) {
    const doc = { updated_at: new Date().toISOString(), shows };
    await ftpWriteText(client, FOLLOWS_PATH, JSON.stringify(doc, null, 2) + '\n');
    console.log(`Updated ${FOLLOWS_PATH}: ${shows.length} followed shows`);
}

function pickEpisodeStream(ep) {
    const streams = (ep && Array.isArray(ep.streams)) ? ep.streams : [];
    for (let i = 0; i < streams.length; i++) {
        if (/\.mp4(\?.*)?$/i.test(streams[i]) || /youtube\.com\/|youtu\.be\//i.test(streams[i])) {
            return streams[i];
        }
    }
    return streams[0] || '';
}

async function followShow(showTitle, showUrl) {
    const shows = readNewSeriesShows();
    const key = normUrl(showUrl);
    let show = shows.find((s) => normUrl(s.url) === key);
    if (!show && showTitle) { show = shows.find((s) => s.title === showTitle); }
    if (!show) {
        throw new Error(`Show not found in new-series.json: ${showTitle} ${showUrl}`);
    }
    const episodes = Array.isArray(show.episodes) ? show.episodes : [];

    const client = await connectFtp();
    try {
        const follows = await readFollows(client);
        const existing = follows.find((f) => f && normUrl(f.url) === normUrl(show.url));
        if (!existing) {
            /* Baseline: everything except the newest episode; the newest one is
               auto-downloaded on the next run and later new ones after that. */
            const seen = {};
            for (let i = 1; i < episodes.length; i++) {
                if (episodes[i] && episodes[i].url) { seen[episodes[i].url] = 1; }
            }
            follows.push({
                title: show.title,
                url: normUrl(show.url),
                followed_at: new Date().toISOString(),
                seen,
                attempts: {}
            });
            console.log(`Following "${show.title}" (${episodes.length} episodes, baseline ${Math.max(0, episodes.length - 1)})`);
        }
        await writeFollows(client, follows);
    } finally {
        client.close();
    }
}

async function unfollowShow(showTitle, showUrl) {
    const key = normUrl(showUrl);
    if (!key && !showTitle) { return; }
    const client = await connectFtp();
    try {
        const follows = await readFollows(client);
        const remaining = follows.filter((f) => {
            if (!f) { return false; }
            if (key && normUrl(f.url) === key) { return false; }
            if (!key && showTitle && f.title === showTitle) { return false; }
            return true;
        });
        console.log(`Unfollowing "${showTitle || showUrl}"`);
        await writeFollows(client, remaining);
    } finally {
        client.close();
    }
}

/* One download/transcode/upload job with its own status item. */
async function runDownloadJob(job) {
    const reporter = new StatusReporter(job);
    activeReporter = reporter;
    try {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-dl-'));
        try {
            reporter.set({ stage: 'downloading', progress: 0, eta_seconds: null });
            const { out, outSize } = await downloadAndTranscode(job, tmpDir, reporter);
            await uploadFileResumable(job, out, reporter);
            await registerInLibrary(job, outSize);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
        reporter.set({ stage: 'done', progress: 100, eta_seconds: 0 });
        await reporter.flush();
    } catch (e) {
        if (!cancelling) {
            reporter.set({ stage: 'failed', message: String((e && e.message) || e).slice(0, 200), eta_seconds: null });
            await reporter.flush();
        }
        throw e;
    } finally {
        reporter.close();
        if (activeReporter === reporter) { activeReporter = null; }
    }
}

async function autoDownload() {
    const shows = readNewSeriesShows();
    const c0 = await connectFtp();
    let follows;
    try {
        follows = await readFollows(c0);
    } finally {
        c0.close();
    }
    if (!follows.length) {
        console.log('No followed shows.');
        return;
    }
    console.log(`Followed shows: ${follows.length}`);

    for (const follow of follows) {
        if (!follow) { continue; }
        const show = shows.find((s) => normUrl(s.url) === normUrl(follow.url)) ||
            shows.find((s) => s.title === follow.title);
        if (!show) {
            console.log(`Show not in current list: ${follow.title}`);
            continue;
        }
        const episodes = Array.isArray(show.episodes) ? show.episodes : [];
        if (!follow.seen || typeof follow.seen !== 'object') { follow.seen = {}; }
        if (!follow.attempts || typeof follow.attempts !== 'object') { follow.attempts = {}; }

        let changed = false;
        for (const ep of episodes) {
            if (!ep || !ep.url) { continue; }
            if (follow.seen[ep.url]) { continue; }

            const stream = pickEpisodeStream(ep);
            if (!stream || !isAllowedUrl(stream)) {
                follow.seen[ep.url] = 1;
                changed = true;
                continue;
            }

            /* already in the library (manual download or earlier auto run)? */
            const libClient = await connectFtp();
            let inLibrary = false;
            try {
                const library = await readLibrary(libClient);
                inLibrary = library.some((it) => it && it.source === stream);
            } finally {
                libClient.close();
            }
            if (inLibrary) {
                follow.seen[ep.url] = 1;
                changed = true;
                continue;
            }

            const attempts = parseInt(follow.attempts[ep.url] || '0', 10) || 0;
            if (attempts >= 3) {
                console.log(`Giving up on ${ep.url} after ${attempts} attempts`);
                follow.seen[ep.url] = 1;
                changed = true;
                continue;
            }

            const job = {
                id: md5(stream),
                url: stream,
                show: show.title,
                episode: ep.title || '',
                auto: true
            };
            console.log(`Auto-downloading ${show.title} - ${job.episode}`);
            try {
                await runDownloadJob(job);
                follow.seen[ep.url] = 1;
                delete follow.attempts[ep.url];
                changed = true;
            } catch (e) {
                follow.attempts[ep.url] = attempts + 1;
                console.error(`Auto-download failed for ${ep.url}: ${e.message}`);
                changed = true;
            }

            /* persist progress after each episode */
            const c = await connectFtp();
            try { await writeFollows(c, follows); } finally { c.close(); }
        }

        if (changed) {
            const c = await connectFtp();
            try { await writeFollows(c, follows); } finally { c.close(); }
        }
    }
}

function installCancelSignalHandlers() {
    const onCancelSignal = (signal) => {
        if (cancelling) { return; }
        cancelling = true;
        console.log(`Received ${signal}, cancelling...`);
        try {
            if (currentChild) { currentChild.kill('SIGKILL'); }
        } catch (e) { /* noop */ }
        const rep = activeReporter;
        const finish = () => {
            if (rep) { try { rep.close(); } catch (e) { /* noop */ } }
            process.exit(0);
        };
        if (rep) {
            rep.set({ stage: 'cancelled', eta_seconds: null });
            Promise.race([
                rep.flush(),
                new Promise((r) => setTimeout(r, 4000))
            ]).then(finish);
            setTimeout(finish, 6000);
        } else {
            setTimeout(finish, 300);
        }
    };
    process.on('SIGINT', () => onCancelSignal('SIGINT'));
    process.on('SIGTERM', () => onCancelSignal('SIGTERM'));
}

async function main() {
    const action = (process.env.DISPATCH_ACTION || 'download').trim().toLowerCase();
    const url = (process.env.DISPATCH_URL || '').trim();

    installCancelSignalHandlers();

    if (action === 'delete') {
        const id = (process.env.DISPATCH_ID || '').trim() || (url ? md5(url) : '');
        if (!/^[0-9a-f]{32}$/.test(id)) {
            throw new Error('delete needs a valid id');
        }
        await deleteMedia(id);
        return;
    }
    if (action === 'follow') {
        await followShow((process.env.DISPATCH_SHOW || '').trim(), url);
        return;
    }
    if (action === 'unfollow') {
        await unfollowShow((process.env.DISPATCH_SHOW || '').trim(), url);
        return;
    }
    if (action === 'auto') {
        await autoDownload();
        return;
    }

    if (!url) {
        throw new Error('DISPATCH_URL is empty: trigger this workflow via the TV app download button');
    }
    if (!isAllowedUrl(url)) {
        throw new Error(`Not an allowed .mp4 stream url: ${url}`);
    }
    const id = md5(url);
    const episode = (process.env.DISPATCH_EPISODE || '').trim() ||
        decodeURIComponent(url.split('/').pop().replace(/\.mp4$/i, ''));
    const job = {
        id,
        url,
        show: (process.env.DISPATCH_SHOW || '').trim(),
        episode
    };

    /* Already downloaded? */
    const client = await connectFtp();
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

    await runDownloadJob(job);
}

main().catch((e) => {
    console.error('Process failed:', e);
    process.exit(1);
});
