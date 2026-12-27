<?php
/*
 * Queue a TV episode download.
 *
 * POST url=<direct .mp4 stream url>&show=<show title>&episode=<episode title>
 * Appends the job to api/queue.json next to this file; the GitHub Actions
 * workflow "Process TV download requests" picks it up, downloads/transcodes it
 * to 720p (same specs as the test stream) and uploads it to the download host.
 *
 * Responds with JSON: {ok, id, status: pending|done, url?}
 */

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

/* Public base URL of the downloaded files on the download host. Keep in sync
   with MEDIA_BASE_URL in scripts/process-downloads.js. */
define('MEDIA_BASE', 'https://dl.shik.app/tv/media');
define('ALLOWED_HOSTS', ['stream.farsicdn.co', 'ispanechannel.it.com']);
define('MAX_QUEUE', 100);

$MEDIA_DIR = __DIR__ . '/../media';
$QUEUE_FILE = __DIR__ . '/queue.json';

function respond($code, $data) {
    http_response_code($code);
    echo json_encode($data, JSON_UNESCAPED_UNICODE);
    exit;
}

function fail($code, $msg) {
    respond($code, ['ok' => false, 'error' => $msg]);
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    fail(405, 'POST only');
}

$url = isset($_POST['url']) ? trim($_POST['url']) : '';
$show = isset($_POST['show']) ? trim($_POST['show']) : '';
$episode = isset($_POST['episode']) ? trim($_POST['episode']) : '';

if ($url === '' || $episode === '') {
    fail(400, 'missing url or episode');
}

$parts = parse_url($url);
$scheme = isset($parts['scheme']) ? strtolower($parts['scheme']) : '';
$host = isset($parts['host']) ? strtolower($parts['host']) : '';
$path = isset($parts['path']) ? $parts['path'] : '';
if ($scheme !== 'https' || !in_array($host, ALLOWED_HOSTS, true) ||
    !preg_match('/\.mp4$/i', $path)) {
    fail(400, 'invalid stream url');
}

function clean_text($text, $max) {
    $text = trim(strip_tags($text));
    if (function_exists('mb_substr')) {
        return mb_substr($text, 0, $max, 'UTF-8');
    }
    return substr($text, 0, $max);
}

$show = clean_text($show, 200);
$episode = clean_text($episode, 200);
$id = md5($url);

/* Already downloaded in this docroot copy? */
if (is_file($MEDIA_DIR . '/' . $id . '.mp4')) {
    respond(200, [
        'ok' => true,
        'id' => $id,
        'status' => 'done',
        'url' => MEDIA_BASE . '/' . $id . '.mp4'
    ]);
}

$fp = @fopen($QUEUE_FILE, 'c+');
if (!$fp) {
    fail(500, 'queue not writable');
}
flock($fp, LOCK_EX);
$raw = stream_get_contents($fp);
$jobs = $raw ? json_decode($raw, true) : [];
if (!is_array($jobs)) {
    $jobs = [];
}

$found = null;
foreach ($jobs as $job) {
    if (isset($job['id']) && $job['id'] === $id) {
        $found = $job;
        break;
    }
}

if ($found && isset($found['status']) && $found['status'] === 'done') {
    flock($fp, LOCK_UN);
    fclose($fp);
    respond(200, [
        'ok' => true,
        'id' => $id,
        'status' => 'done',
        'url' => MEDIA_BASE . '/' . $id . '.mp4'
    ]);
}

/* Clicking download again after the worker gave up retries the job. */
if ($found && isset($found['status']) && $found['status'] === 'failed' &&
    (isset($found['attempts']) ? (int)$found['attempts'] : 0) >= 3) {
    foreach ($jobs as $i => $job) {
        if (isset($job['id']) && $job['id'] === $id) {
            $jobs[$i]['status'] = 'pending';
            $jobs[$i]['attempts'] = 0;
            $found = $jobs[$i];
            ftruncate($fp, 0);
            rewind($fp);
            fwrite($fp, json_encode($jobs, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
            fflush($fp);
            break;
        }
    }
}

if (!$found) {
    if (count($jobs) >= MAX_QUEUE) {
        flock($fp, LOCK_UN);
        fclose($fp);
        fail(429, 'queue is full');
    }
    $jobs[] = [
        'id' => $id,
        'url' => $url,
        'show' => $show,
        'episode' => $episode,
        'status' => 'pending',
        'attempts' => 0,
        'created_at' => gmdate('c')
    ];
    ftruncate($fp, 0);
    rewind($fp);
    fwrite($fp, json_encode($jobs, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT));
    fflush($fp);
}

flock($fp, LOCK_UN);
fclose($fp);

respond(200, ['ok' => true, 'id' => $id, 'status' => 'pending']);
