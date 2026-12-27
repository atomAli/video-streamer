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
 *   2. download the stream
 *   3. transcode it to the same specs as the test stream (720p H.264 High@4.1,
 *      AAC LC 48k stereo, faststart MP4, ~1.2 Mbps)
 *   4. upload it to /public_html/tv/media/<id>.mp4 on the download host (FTPS)
 *   5. add the streamable URL to /public_html/tv/my-media.json
 *      ("فیلم و سریال های من" page reads it)
 *
 * FTP connections are opened only when needed: the host drops idle control
 * connections, so we never keep one open during download/transcode.
 */

const { Client } = require('basic-ftp');
const { PassThrough, Readable } = require('stream');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

/* Live docroot of dl.shik.app/tv/ on the ParsPack download host */
const BASE = '/public_html/tv';
const MEDIA_DIR = `${BASE}/media`;
const LIBRARY_PATH = `${BASE}/my-media.json`;

/* Public URL of the media files (keep in sync with MEDIA_BASE in templates/new-series.js) */
const MEDIA_BASE = (process.env.MEDIA_BASE_URL || 'https://dl.shik.app/tv/media').replace(/\/+$/, '');

const ALLOWED_HOSTS = ['stream.farsicdn.co', 'ispanechannel.it.com'];
const DOWNLOAD_TIMEOUT_MS = 45 * 60 * 1000;
const TRANSCODE_TIMEOUT_MS = 120 * 60 * 1000;

function md5(text) {
    return crypto.createHash('md5').update(text).digest('hex');
}

function connectFtp() {
    const client = new Client(180000);
    client.ftp.verbose = true;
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

function isAllowedUrl(url) {
    let u;
    try {
        u = new URL(url);
    } catch (e) {
        return false;
    }
    return u.protocol === 'https:' &&
        ALLOWED_HOSTS.indexOf(u.hostname.toLowerCase()) !== -1 &&
        /\.mp4$/i.test(u.pathname);
}

function run(cmd, args, timeout) {
    execFileSync(cmd, args, {
        stdio: ['ignore', 'inherit', 'inherit'],
        timeout,
        maxBuffer: 8 * 1024 * 1024
    });
}

function ffmpegArgs(src, out) {
    /* Same specs as the test stream (templates/test.js): 720p H.264 High@4.1
       yuv420p + AAC LC 48k stereo, ~1.2 Mbps video, faststart MP4. */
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
    run('curl', ['-L', '--fail', '--retry', '3', '--retry-delay', '5', '-sS', '-o', src, job.url],
        DOWNLOAD_TIMEOUT_MS);
    const srcSize = fs.statSync(src).size;
    if (srcSize < 1000000) {
        throw new Error(`source too small (${srcSize} bytes)`);
    }
    console.log(`Downloaded ${(srcSize / 1048576).toFixed(1)} MB, transcoding to 720p...`);
    run('ffmpeg', ffmpegArgs(src, out), TRANSCODE_TIMEOUT_MS);
    fs.unlinkSync(src);
    const outSize = fs.statSync(out).size;
    if (outSize < 500000) {
        throw new Error(`transcoded file too small (${outSize} bytes)`);
    }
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

/*
 * Upload the file in resumable form: the link to the host is slow and the
 * server resets long transfers, so we upload to <id>.part and every attempt
 * appends from whatever the server already has (APPE), then rename to <id>.mp4.
 */
async function uploadFileResumable(job, out) {
    const remote = `${MEDIA_DIR}/${job.id}.mp4`;
    const part = `${MEDIA_DIR}/${job.id}.part`;
    const total = fs.statSync(out).size;
    console.log(`Uploading ${(total / 1048576).toFixed(1)} MB to ${remote} ...`);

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
                if (remoteSize > 0) {
                    console.log(`Resuming upload at ${(remoteSize / 1048576).toFixed(1)} MB (attempt ${attempt})`);
                    await client.appendFrom(fs.createReadStream(out, { start: remoteSize }), part);
                } else {
                    await client.uploadFrom(fs.createReadStream(out), part);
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

async function main() {
    const url = (process.env.DISPATCH_URL || '').trim();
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

main().catch((e) => {
    console.error('Process failed:', e);
    process.exit(1);
});
