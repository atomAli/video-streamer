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
    const phpFile = path.join(DIST, 'api', 'download.php');
    console.log('local download.php:', fs.existsSync(phpFile) ? fs.statSync(phpFile).size : 'missing');

    await step('big 200k via Readable -> /public_html/tv/api/big.bin', async (c) => {
        await c.ensureDir('/public_html/tv/api');
        await c.uploadFrom(Readable.from([Buffer.alloc(200 * 1024, 'x')]), '/public_html/tv/api/big.bin');
        return 'size=' + await c.size('/public_html/tv/api/big.bin');
    }, 25000);

    await step('50 bytes -> /tv/api/new1.txt', async (c) => {
        await c.uploadFrom(Readable.from(['x'.repeat(50)]), '/tv/api/new1.txt');
        return 'size=' + await c.size('/tv/api/new1.txt');
    }, 15000);

    await step('4207 bytes via Readable -> /tv/api/new2.txt', async (c) => {
        await c.uploadFrom(Readable.from([Buffer.alloc(4207, 'y')]), '/tv/api/new2.txt');
        return 'size=' + await c.size('/tv/api/new2.txt');
    }, 15000);

    await step('4207 fs stream -> /public_html/tv/api/test.php', async (c) => {
        await c.uploadFrom(fs.createReadStream(phpFile), '/public_html/tv/api/test.php');
        return 'size=' + await c.size('/public_html/tv/api/test.php');
    }, 15000);

    await step('4207 fs stream -> /tv/api/test.php', async (c) => {
        await c.uploadFrom(fs.createReadStream(phpFile), '/tv/api/test.php');
        return 'size=' + await c.size('/tv/api/test.php');
    }, 15000);

    await step('sizes', async (c) => {
        const paths = [
            '/tv/api/new1.txt', '/tv/api/new2.txt', '/tv/api/test.php', '/tv/api/download.php',
            '/public_html/tv/api/big.bin', '/public_html/tv/api/test.php'
        ];
        const out = [];
        for (const p of paths) {
            try { out.push(p + ' size=' + await c.size(p)); }
            catch (e) { out.push(p + ' ERR ' + e.message.slice(0, 50)); }
        }
        return '\n' + out.join('\n');
    });
})();
