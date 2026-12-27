/* Temporary FTP diagnostics (delete after use). */
const { Client } = require('basic-ftp');
const { Readable } = require('stream');
const fs = require('fs');
const path = require('path');

const DIST = path.join(__dirname, '..', 'dist', 'tv');

async function withClient(fn, timeoutMs) {
    const client = new Client(timeoutMs || 12000);
    client.ftp.verbose = true;
    try {
        await client.access({
            host: process.env.FTP_HOST,
            user: process.env.FTP_USER,
            password: process.env.FTP_PASSWORD,
            port: parseInt(process.env.FTP_PORT || '21', 10),
            secure: false
        });
        return await fn(client);
    } finally {
        try { client.close(); } catch (e) { /* noop */ }
    }
}

async function step(name, fn, timeoutMs) {
    const t = Date.now();
    try {
        const res = await withClient(fn, timeoutMs);
        console.log(`STEP ${name} OK (${Date.now() - t}ms)`, res === undefined ? '' : String(res).slice(0, 800));
    } catch (e) {
        console.log(`STEP ${name} FAIL (${Date.now() - t}ms):`, e.message);
    }
}

(async () => {
    await step('probe sizes', async (c) => {
        const paths = [
            '/tv/index.html', '/tv/api/download.php', '/tv/ftp-debug-root.txt',
            '/public_html/tv/index.html', '/public_html/index.html',
            '/domains/dl.shik.app/public_html/index.html',
            '/domains/dl.shik.app/public_html/tv/index.html',
            '/htdocs/tv/index.html', '/www/tv/index.html'
        ];
        const out = [];
        for (const p of paths) {
            try { out.push(p + ' size=' + await c.size(p)); }
            catch (e) { out.push(p + ' ERR ' + e.message.slice(0, 50)); }
        }
        return '\n' + out.join('\n');
    });

    await step('probe dirs', async (c) => {
        const dirs = ['/', '/public_html', '/public_html/tv', '/domains', '/domains/dl.shik.app', '/domains/dl.shik.app/public_html'];
        const out = [];
        for (const d of dirs) {
            try { await c.cd(d); out.push(d + ' OK pwd=' + await c.pwd()); }
            catch (e) { out.push(d + ' ERR ' + e.message.slice(0, 50)); }
        }
        return '\n' + out.join('\n');
    });

    await step('sync-sim first file', async (c) => {
        const local = path.join(DIST, 'api', 'download.php');
        console.log('local exists:', fs.existsSync(local), fs.existsSync(local) ? fs.statSync(local).size : '');
        const t0 = Date.now();
        await c.ensureDir('/tv/api');
        console.log('ensureDir(/tv/api) took', Date.now() - t0, 'ms');
        await c.uploadFrom(fs.createReadStream(local), '/tv/api/download.php');
        return 'uploaded ' + fs.statSync(local).size + ' bytes';
    }, 20000);

    await step('upload /public_html/tv/api/ftp-debug2.txt', async (c) => {
        await c.ensureDir('/public_html/tv/api');
        await c.uploadFrom(Readable.from(['hello2 ' + new Date().toISOString() + '\n']), '/public_html/tv/api/ftp-debug2.txt');
        return 'uploaded';
    });

    await step('upload /ftp-root-debug.txt', (c) =>
        c.uploadFrom(Readable.from(['hello-root ' + new Date().toISOString() + '\n']), '/ftp-root-debug.txt'));
})();
