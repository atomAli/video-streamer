/*
 * TV app runtime config. The token is filled in at build time from the
 * TV_DISPATCH_TOKEN secret (build-tv.js); it is a fine-grained GitHub token
 * with "Actions: read and write" on this repository only, used by the
 * "دانلود" button to dispatch process-downloads.yml.
 */
window.__CVP_TV_CONFIG__ = {
    token: __CVP_TV_DISPATCH_TOKEN__,
    repo: 'atomAli/video-streamer',
    workflow: 'process-downloads.yml',
    ref: 'main'
};
