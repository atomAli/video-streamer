/*
 * Process TV download requests.
 *
 * The "دانلود" button in the TV app (templates/api/download.php) appends a job
 * to <docroot>/api/queue.json on the host. This worker runs from GitHub Actions:
 *
 *   1. reads the queue file(s) from the FTP host
 *   2. downloads each queued stream, transcodes it to the same specs as the
 *      test stream (720p H.264 High/AAC, faststart MP4, ~1.2 Mbps)
 *   3. uploads it to <docroot>/media/<id>.mp4 on the download host
 *   4. adds the new streamable URL to my-media.json (→ "فیلم و سریال های من")
 *   5. removes the job from the queue
 *
 * Optional DISPATCH_URL / DISPATCH_SHOW / DISPATCH_EPISODE env vars add a job
 * from workflow_dispatch.
 */

const { Client } = require('basic-ftp');
const { PassThrough, Readable } = require('stream');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MY_MEDIA_PATH = path.join(ROOT, 'my-media.json');

/* The host keeps two copies of the TV app; upload to both, like sync-host-tv.js */
const TARGETS = ['/tv', '/public_html/tv'];
const QUEUE_REL = 'api/queue.json';
const MEDIA_REL = 'media';

/* Public URL of the media files (keep in sync with MEDIA_BASE in download.php) */
const MEDIA_BASE = (process.env.MEDIA_BASE_URL || 'https://dl.shik.app/tv/media').replace(/\/+$/, '');

const ALLOWED_HOSTS = ['stream.farsicdn.co', 'ispanechannel.it.com'];
const MAX_JOBS = parseInt(process.env.MAX_JOBS_PER_RUN || '2', 10);
const MAX_ATTEMPTS = 3;
const DOWNLOAD_TIMEOUT_MS = 45 * 60 * 1000;
const TRANSCODE_TIMEOUT_MS = 120 * 60 * 1000;

function md5(text) {
    return crypto.createHash('md5').update(text).digest('hex');
}

function ftpClient() {
    const client = new Client();
    client.ftp.timeout = 120000;
    return client.access({
        host: process.env.FTP_HOST,
        user: process.env.FTP_USER,
        password: process.env.FTP_PASSWORD,
        port: parseInt(process.env.FTP_PORT || '21', 10),
        secure: false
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

function readMyMedia() {
    if (!fs.existsSync(MY_MEDIA_PATH)) {
        return [];
    }
    try {
        const data = JSON.parse(fs.readFileSync(MY_MEDIA_PATH, 'utf-8'));
        return Array.isArray(data) ? data : [];
    } catch (e) {
        console.error(`Could not read my-media.json: ${e.message}`);
        return [];
    }
}

async function readQueues(client) {
    const jobs = new Map();
    const paths = [];
    for (const target of TARGETS) {
        const remote = `${target}/${QUEUE_REL}`;
        try {
            const raw = await ftpReadText(client, remote);
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                paths.push(remote);
                for (const job of parsed) {
                    if (job && job.id && job.url && !jobs.has(job.id)) {
                        jobs.set(job.id, job);
                    }
                }
                console.log(`Queue ${remote}: ${parsed.length} jobs`);
            }
        } catch (e) {
            /* no queue file in this copy yet */
        }
    }
    return { jobs, paths };
}

function addDispatchJob(jobs) {
    const url = (process.env.DISPATCH_URL || '').trim();
    if (!url) {
        return;
    }
    if (!isAllowedUrl(url)) {
        console.error(`DISPATCH_URL is not an allowed .mp4 url: ${url}`);
        return;
    }
    const id = md5(url);
    if (jobs.has(id)) {
        return;
    }
    const episode = (process.env.DISPATCH_EPISODE || '').trim() ||
        decodeURIComponent(url.split('/').pop().replace(/\.mp4$/i, ''));
    jobs.set(id, {
        id,
        url,
        show: (process.env.DISPATCH_SHOW || '').trim(),
        episode,
        status: 'pending',
        attempts: 0,
        created_at: new Date().toISOString()
    });
    console.log(`Added dispatch job ${id} (${episode})`);
}

async function writeQueues(client, paths, jobs) {
    if (!paths.length) {
        return;
    }
    const text = JSON.stringify(jobs, null, 2) + '\n';
    for (const remote of paths) {
        await ftpWriteText(client, remote, text);
        console.log(`Updated ${remote} (${jobs.length} jobs left)`);
    }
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

async function downloadAndTranscode(job, tmpDir) {
    const src = path.join(tmpDir, job.id + '.src.mp4');
    const out = path.join(tmpDir, job.id + '.mp4');
    console.log(`  downloading ${job.url}`);
    run('curl', ['-L', '--fail', '--retry', '3', '--retry-delay', '5', '-sS', '-o', src, job.url],
        DOWNLOAD_TIMEOUT_MS);
    const srcSize = fs.statSync(src).size;
    if (srcSize < 1000000) {
        throw new Error(`source too small (${srcSize} bytes)`);
    }
    console.log(`  downloaded ${(srcSize / 1048576).toFixed(1)} MB, transcoding...`);
    run('ffmpeg', ffmpegArgs(src, out), TRANSCODE_TIMEOUT_MS);
    fs.unlinkSync(src);
    const outSize = fs.statSync(out).size;
    if (outSize < 500000) {
        throw new Error(`transcoded file too small (${outSize} bytes)`);
    }
    console.log(`  transcoded to ${(outSize / 1048576).toFixed(1)} MB`);
    return { out, outSize };
}

async function uploadMedia(client, localFile, id) {
    for (const target of TARGETS) {
        const remote = `${target}/${MEDIA_REL}/${id}.mp4`;
        await client.ensureDir(path.posix.dirname(remote));
        await client.uploadFrom(fs.createReadStream(localFile), remote);
        console.log(`  uploaded ${remote}`);
    }
}

async function processOnce() {
    const client = await ftpClient();
    console.log('Connected to FTP');
    try {
        const { jobs, paths } = await readQueues(client);
        addDispatchJob(jobs);

        const myMedia = readMyMedia();
        const haveIds = new Set(myMedia.map((m) => m && m.id));

        let queueDirty = false;
        for (const [id] of Array.from(jobs.entries())) {
            if (haveIds.has(id)) {
                jobs.delete(id);
                queueDirty = true;
            }
        }

        const pending = Array.from(jobs.values()).filter((job) =>
            (job.status === 'pending' || job.status === 'failed' || !job.status) &&
            (parseInt(job.attempts || '0', 10) || 0) < MAX_ATTEMPTS
        ).sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));

        console.log(`Pending jobs: ${pending.length}`);
        const todo = pending.slice(0, MAX_JOBS);
        if (!todo.length) {
            if (queueDirty) {
                await writeQueues(client, paths, Array.from(jobs.values()));
            }
            return;
        }

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-dl-'));
        let mediaChanged = false;
        try {
            for (const job of todo) {
                const id = job.id;
                console.log(`\n=== ${job.show ? job.show + ' - ' : ''}${job.episode || job.url}`);
                try {
                    const { out, outSize } = await downloadAndTranscode(job, tmpDir);
                    await uploadMedia(client, out, id);
                    fs.unlinkSync(out);

                    myMedia.unshift({
                        id,
                        source: job.url,
                        url: `${MEDIA_BASE}/${id}.mp4`,
                        show: job.show || '',
                        episode: job.episode || '',
                        size_bytes: outSize,
                        added_at: new Date().toISOString()
                    });
                    mediaChanged = true;
                    jobs.delete(id);
                    console.log(`  added to library: ${MEDIA_BASE}/${id}.mp4`);
                } catch (e) {
                    const message = (e && e.message) ? e.message : String(e);
                    console.error(`  job ${id} failed: ${message}`);
                    job.attempts = (parseInt(job.attempts || '0', 10) || 0) + 1;
                    job.status = 'failed';
                    job.error = message.slice(0, 300);
                    job.failed_at = new Date().toISOString();
                }
            }
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        await writeQueues(client, paths, Array.from(jobs.values()));

        if (mediaChanged) {
            fs.writeFileSync(MY_MEDIA_PATH, JSON.stringify(myMedia, null, 2) + '\n', 'utf-8');
            console.log(`\nmy-media.json updated: ${myMedia.length} items`);
        }
    } finally {
        client.close();
    }
}

async function main() {
    await processOnce();
}

main().catch((e) => {
    console.error('Process failed:', e);
    process.exit(1);
});
