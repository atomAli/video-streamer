/* Temporary FTP diagnostics (delete after use). */
const { Client } = require('basic-ftp');
const transferLib = require('basic-ftp/dist/transfer.js');
const { Readable } = require('stream');
const fs = require('fs');
const path = require('path');

const DIST = path.join(__dirname, '..', 'dist', 'tv');

async function withClient(fn, opts) {
    opts = opts || {};
    const client = new Client(opts.timeout || 12000);
    if (opts.prepareTransfer) { client.prepareTransfer = opts.prepareTransfer; }
    client.ftp.verbose = true;
    try {
        await client.access({
            host: process.env.FTP_HOST,
            user: process.env.FTP_USER,
            password: process.env.FTP_PASSWORD,
            port: parseInt(process.env.FTP_PORT || '21', 10),
            secure: opts.secure || false,
            secureOptions: { rejectUnauthorized: false }
        });
        return await fn(client);
    } finally {
        try { client.close(); } catch (e) { /* noop */ }
    }
}

async function step(name, fn, opts) {
    const t = Date.now();
    try {
        const res = await withClient(fn, opts);
        console.log(`STEP ${name} OK (${Date.now() - t}ms)`, res === undefined ? '' : String(res).slice(0, 800));
    } catch (e) {
        console.log(`STEP ${name} FAIL (${Date.now() - t}ms):`, e.message);
    }
}

(async () => {
    await step('tiny php file (no big data)', (c) =>
        c.uploadFrom(Readable.from(['<?php echo "php-ok " . PHP_VERSION;']), '/public_html/tv/api/php-test.php'), { timeout: 15000 });

    await step('PASV upload 4207 bytes', (c) =>
        c.uploadFrom(Readable.from([Buffer.alloc(4207, 'p')]), '/public_html/tv/api/pasv-test.bin'),
        { timeout: 15000, prepareTransfer: transferLib.enterPassiveModeIPv4_forceControlHostIP });

    await step('FTPS secure:true upload 4207 bytes', (c) =>
        c.uploadFrom(Readable.from([Buffer.alloc(4207, 's')]), '/public_html/tv/api/ftps-test.bin'),
        { timeout: 15000, secure: true });

    await step('sizes', async (c) => {
        const paths = [
            '/public_html/tv/api/php-test.php',
            '/public_html/tv/api/pasv-test.bin',
            '/public_html/tv/api/ftps-test.bin'
        ];
        const out = [];
        for (const p of paths) {
            try { out.push(p + ' size=' + await c.size(p)); }
            catch (e) { out.push(p + ' ERR ' + e.message.slice(0, 60)); }
        }
        return '\n' + out.join('\n');
    });
})();
