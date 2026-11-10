// ==UserScript==
// @name         FH Autologin
// @namespace    http://tampermonkey.net/
// @version      2026-11-10
// @description  Clicks the login button on eLearning & myUAP and selects the FH account in Microsoft Online if necessary.
// @author       Thomas H.
// @match        https://*.fh-ooe.at/*
// @match        https://*.fhooe.at/*
// @match        https://*.uap.at/*
// @match        https://login.microsoftonline.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=fh-ooe.at
// @grant        none
// @downloadURL  https://raw.githubusercontent.com/HinterleitnerThomas/UsefulFHTampermonkeyScripts/refs/heads/main/elearning_autologin.user.js
// @updateURL    https://raw.githubusercontent.com/HinterleitnerThomas/UsefulFHTampermonkeyScripts/refs/heads/main/elearning_autologin.user.js
// ==/UserScript==

(function () {
    'use strict';

    // ---------------------------------------------------------------- config

    // Domains of FH services (the FH is moving from fh-ooe.at / fhooe.at to uap.at).
    // Used for both: "who sent me to the Microsoft login?" and "which hosts does this script act on?"
    const FH_SITE_DOMAINS = ['fh-ooe.at', 'fhooe.at', 'uap.at'];

    // Mail domains of the FH Microsoft account (the part after the @, subdomains included).
    const FH_ACCOUNT_DOMAINS = ['fhooe.at', 'fh-ooe.at', 'uap.at'];

    // Never repeat the same automatic action within this time (prevents login loops when something fails).
    const RETRY_BLOCK_MS = 30 * 1000;

    // ---------------------------------------------------------------- helpers

    const log = (...args) => console.debug('[FH Autologin]', ...args);

    function inDomains(host, domains) {
        host = String(host || '').toLowerCase();
        return domains.some((d) => host === d || host.endsWith('.' + d));
    }

    function httpsHostOf(url) {
        try {
            const u = new URL(url);
            return u.protocol === 'https:' ? u.hostname.toLowerCase() : null;
        } catch (_) {
            return null;
        }
    }

    // sessionStorage is per tab & per origin, exactly the scope a retry block needs.
    function recently(key) {
        try {
            const t = Number(sessionStorage.getItem('fhAutologin.' + key));
            return Date.now() - t < RETRY_BLOCK_MS;
        } catch (_) {
            return false;
        }
    }

    function mark(key) {
        try {
            sessionStorage.setItem('fhAutologin.' + key, String(Date.now()));
        } catch (_) { /* ignore */ }
    }

    // ---------------------------------------------------------------- Moodle (eLearning)

    function handleMoodle() {
        // A manual logout must stay a logout, even if Moodle sends us to the login page afterwards.
        document.addEventListener('click', (e) => {
            const a = e.target && e.target.closest && e.target.closest('a[href*="/login/logout.php"]');
            if (a) mark('logout');
        }, true);

        if (location.pathname !== '/login/index.php') return;
        if (recently('logout')) return log('manual logout just happened, not logging in');
        if (recently('click')) return log('already tried a moment ago, not retrying');

        // Login page with an error message (e.g. failed OIDC login) -> leave it to the human.
        if (document.querySelector('#loginerrormessage, .loginerrors, .alert-danger')) return log('login page shows an error');

        // Button "FH OÖ Login" (Hochschulangehörige) = link to the OpenID Connect auth plugin
        const link = [...document.querySelectorAll('a[href*="/auth/oidc/"]')]
            .find((a) => httpsHostOf(a.href) === location.hostname);
        if (!link) return log('no OIDC login link found');

        mark('click');
        log('clicking OIDC login link');
        link.click();
    }

    // ---------------------------------------------------------------- myUAP (Flutter web app)

    function handleMyUap() {
        // We come straight from Microsoft and are (still) not logged in: either a manual logout
        // or a failed/unfinished login. Both must not trigger another automatic login.
        if (httpsHostOf(document.referrer) === 'login.microsoftonline.com') return log('page was opened by Microsoft, staying passive');

        // myUAP is a single page app drawn on a canvas:
        //  - the login screen can appear at any time without a page load (-> polling)
        //  - buttons only exist in the DOM after Flutter's accessibility tree got enabled
        const LOGIN_PATH = /^\/login\/?$/;
        const LOGIN_LABEL = /anmelden|log\s?in|sign\s?in/i;

        const timer = setInterval(() => {
            if (!LOGIN_PATH.test(location.pathname)) return;
            if (recently('click')) return;

            const placeholder = document.querySelector('flt-semantics-placeholder');
            if (placeholder) {
                placeholder.click(); // "Enable accessibility", tree is built asynchronously
                return;
            }

            const buttons = [...document.querySelectorAll('flt-semantics[role="button"]')]
                .filter((b) => LOGIN_LABEL.test(b.textContent || b.getAttribute('aria-label') || ''));
            if (buttons.length !== 1) return;

            mark('click');
            clearInterval(timer);
            log('clicking login button');
            buttons[0].click();
        }, 500);
    }

    // ---------------------------------------------------------------- Microsoft account picker

    // Who sent the browser to the Microsoft login page?
    function microsoftRequesterHosts() {
        const params = new URLSearchParams(location.search);
        const hosts = ['redirect_uri', 'wreply', 'wtrealm'] // OAuth2 / OpenID Connect, WS-Federation
            .map((name) => httpsHostOf(params.get(name)))
            .filter(Boolean);

        // Protocols without the target in the URL (SAML): fall back to the referrer.
        if (hosts.length === 0) {
            const ref = httpsHostOf(document.referrer);
            if (ref) hosts.push(ref);
        }
        return hosts;
    }

    function findFhAccountTiles() {
        // Each tile of the "Pick an account" list carries the sign-in name in data-test-id.
        return [...document.querySelectorAll('[role="button"][data-test-id]')].filter((tile) => {
            const name = tile.getAttribute('data-test-id').toLowerCase();
            const at = name.lastIndexOf('@');
            return at > 0 && inDomains(name.slice(at + 1), FH_ACCOUNT_DOMAINS);
        });
    }

    // If not logged in with Microsoft -> there is no account list, this does nothing
    // If Microsoft continues on its own (single sign on) -> the page navigates away, this does nothing
    // If the login was not started by a FH service -> this does nothing
    // If an account list is shown -> selects the FH account (only if exactly one is listed)
    function handleMicrosoft() {
        if (/logout|signout/i.test(location.pathname)) return;

        const hosts = microsoftRequesterHosts();
        if (hosts.length === 0 || !hosts.every((h) => inDomains(h, FH_SITE_DOMAINS))) return; // not FH related

        const key = 'pick.' + hosts[0];
        if (recently(key)) return log('already picked an account a moment ago, not retrying');

        let done = false;
        const observer = new MutationObserver(tryPick);
        const stop = () => { done = true; observer.disconnect(); };

        function tryPick() {
            if (done) return;
            const tiles = findFhAccountTiles();
            if (tiles.length === 0) return;
            stop();
            if (tiles.length > 1) return log('more than one FH account listed, not choosing');

            mark(key);
            log('selecting FH account for', hosts[0]);
            tiles[0].click();
        }

        observer.observe(document.documentElement, { childList: true, subtree: true });
        setTimeout(stop, 20 * 1000);
        tryPick();
    }

    // ---------------------------------------------------------------- dispatch

    const host = location.hostname.toLowerCase();

    if (host === 'login.microsoftonline.com') {
        handleMicrosoft();
    } else if (inDomains(host, FH_SITE_DOMAINS)) {
        if (host.startsWith('elearning.')) handleMoodle();
        else if (host.startsWith('my.')) handleMyUap();
        // LEVIS needs no handler: it redirects to Microsoft on its own.
    }
})();
