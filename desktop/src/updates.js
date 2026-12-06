// The update notice, as on Ubuntu (src/window/updateButton.js and src/lib/updateNotice.js):
// "Update available" in the window's title bar, and a notification a little after login with
// short release notes (Rust says when). Both ask GitHub's public releases API (no sign-in,
// nothing about you is sent), and Check for updates (Settings → About) turns both off. Until
// the signed updater is in the releases, the button opens the release's page to download it.
import {GITHUB_COM} from '@shared/accounts.js';
import {RELEASES_PATH, findUpdate, releaseNotesSummary} from '@lib/updates.js';
import {REPO_URL} from '@lib/config.js';
import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';

import {GitHubClient} from './platform/github.js';
import {openLink} from './platform/tauri.js';

// Refresh checks again, but not more often than this (GitHub allows 60 anonymous calls an hour).
const MIN_INTERVAL_MS = 10 * 60 * 1000;

/** The newest release if it's newer than this app ({version, release}), else null. */
export async function checkForUpdate(signal = null) {
    const releases = await new GitHubClient('dev', GITHUB_COM)._get(RELEASES_PATH, null, signal);
    return findUpdate(releases, __APP_VERSION__);
}

/** A release's page, only if it's one of Source Glance's. */
function releasePage(release) {
    const url = release?.html_url;
    return typeof url === 'string' && url.startsWith(`${REPO_URL}/releases/`) ? url : `${REPO_URL}/releases/latest`;
}

export class UpdateButton {
    /** `button` is the title bar's (hidden) Update available button. */
    constructor({button, settings}) {
        this._button = button;
        this._settings = settings;
        this._lastCheck = 0;
        this._update = null;
        button.addEventListener('click', () => {
            if (this._update)
                openLink(releasePage(this._update.release)).catch(e => console.warn('sourceglance: link refused', e));
        });
        // A little after login (Rust says when), the notification with short release notes.
        listen('update-notice', () => this._notify());
    }

    async _notify() {
        // The check at launch counts, unless it failed (offline at login, say).
        await this.check();
        if (!this._update)
            return;
        const notes = releaseNotesSummary(this._update.release.body) || 'A new version is ready to install.';
        invoke('notify_update', {version: this._update.version, notes})
            .catch(e => console.warn('sourceglance: update notification failed', e));
    }

    /** Checks for a newer release, at most every few minutes unless `force`. */
    async check({force = false} = {}) {
        if (!this._settings.get('check-updates', true)) {
            this._update = null;
            this._button.hidden = true;
            return;
        }
        if (!force && Date.now() - this._lastCheck < MIN_INTERVAL_MS)
            return;
        try {
            this._update = await checkForUpdate();
            this._lastCheck = Date.now();
        } catch (e) {
            // Offline or rate-limited: keep quiet and try again next time.
            console.debug('sourceglance: update check failed', e);
            return;
        }
        this._button.hidden = !this._update;
        if (this._update)
            this._button.title = `Source Glance ${this._update.version} is available. Click to open its release page and download it.`;
    }
}
