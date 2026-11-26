// ==UserScript==
// @name         FH Autologin
// @namespace    http://tampermonkey.net/
// @version      2026-11-26
// @description  Clicks the login button on eLearning & myUAP and selects the FH account in Microsoft Online if necessary.
// @author       Thomas H.
// @match        https://*.fh-ooe.at/*
// @match        https://*.fhooe.at/*
// @match        https://*.uap.at/*
// @match        https://login.microsoftonline.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=fh-ooe.at
// @run-at       document-idle
// @noframes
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
    function storeGet(key) {
        try {
            return sessionStorage.getItem('fhAutologin.' + key);
        } catch (_) {
            return null;
        }
    }

    function storeSet(key, value) {
        try {
            sessionStorage.setItem('fhAutologin.' + key, String(value));
        } catch (_) { /* ignore */ }
    }

    function recently(key, ms = RETRY_BLOCK_MS) {
        return Date.now() - Number(storeGet(key)) < ms;
    }

    function mark(key) {
        storeSet(key, Date.now());
    }

    // Attempt log (a safety fuse against endless login loops): how many automatic actions in the last windowMs?
    function readAttempts(key) {
        try {
            const list = JSON.parse(storeGet('attempts.' + key) || '[]');
            return Array.isArray(list) ? list : [];
        } catch (_) {
            return [];
        }
    }

    function attemptsWithin(key, windowMs) {
        return readAttempts(key).filter((t) => Date.now() - t < windowMs).length;
    }

    function recordAttempt(key) {
        storeSet('attempts.' + key, JSON.stringify([...readAttempts(key), Date.now()].slice(-10)));
    }

    // Polls until find() returns something truthy (or the timeout is over -> null).
    function waitFor(find, timeoutMs, intervalMs = 250) {
        return new Promise((resolve) => {
            const start = Date.now();
            (function poll() {
                const result = find();
                if (result) return resolve(result);
                if (Date.now() - start >= timeoutMs) return resolve(null);
                setTimeout(poll, intervalMs);
            })();
        });
    }

    // ---------------------------------------------------------------- Moodle (eLearning)

    async function handleMoodle() {
        // A manual logout must stay a logout, even if Moodle sends us to the login page afterwards.
        document.addEventListener('click', (e) => {
            const a = e.target && e.target.closest && e.target.closest('a[href*="/login/logout.php"]');
            if (a) mark('logout');
        }, true);

        if (!/^\/login\/(index\.php)?$/.test(location.pathname)) return;
        if (recently('logout')) return log('manual logout just happened, not logging in');
        if (attemptsWithin('moodle', RETRY_BLOCK_MS) > 0) return log('already tried a moment ago, not retrying');
        if (attemptsWithin('moodle', 5 * 60 * 1000) >= 3) return log('tried too often in the last minutes, giving up');

        // Moodle shows red alerts on the login page for harmless reasons as well
        // (e.g. "Your session has timed out. Please log in again."), so an alert alone must not stop us.
        // It only counts as "the login just failed" if we tried to log in shortly before.
        if (document.querySelector('#loginerrormessage, .loginerrors, .alert-danger')
            && attemptsWithin('moodle', 10 * 60 * 1000) > 0) {
            return log('login page shows an error after a recent attempt');
        }

        // Button "FH OÖ Login" (Hochschulangehörige) = link to the OpenID Connect auth plugin
        const link = await waitFor(() => [...document.querySelectorAll('a[href*="/auth/oidc/"]')]
            .find((a) => httpsHostOf(a.href) === location.hostname), 10 * 1000);
        if (!link) return log('no OIDC login link found');

        recordAttempt('moodle');
        log('clicking OIDC login link');
        link.click();
    }

    // ---------------------------------------------------------------- myUAP (Flutter web app)

    function handleMyUap() {
        // myUAP is a single page app drawn on a canvas:
        //  - the login screen can appear at any time without a page load (-> polling)
        //  - buttons only exist in the DOM after Flutter's accessibility tree got enabled
        //  - Flutter sometimes ignores a click right after the tree appeared or while the mouse is moving
        //    (-> wait until the button was there for a moment, verify, retry with a full pointer sequence)
        const LOGIN_PATH = /^\/login\/?$/;
        const LOGIN_LABEL = /anmelden|log\s?in|sign\s?in/i;
        const LOGOUT_LABEL = /abmelden|log\s?out|sign\s?out/i;
        const MS_GUARD_MS = 20 * 1000;     // see cameFromMicrosoft
        const MAX_CLICKS_PER_PAGE = 3;
        const CLICK_GAP_MS = 6 * 1000;     // wait this long for the click to take effect before retrying
        const MIN_SEEN_TICKS = 2;          // button must be visible for this many polls before the first click

        const start = Date.now();
        const nav = performance.getEntriesByType && performance.getEntriesByType('navigation')[0];
        // We come straight from Microsoft and are (still) not logged in: either a manual logout
        // or a failed/unfinished login. Both must not trigger another automatic login.
        // document.referrer survives reloads of the tab, so it only counts for a real navigation, and the login
        // screen has to show up right after arriving (otherwise it is a session that expired later on).
        const cameFromMicrosoft = httpsHostOf(document.referrer) === 'login.microsoftonline.com'
            && (!nav || nav.type === 'navigate');

        let passive = false;
        let loggedOutByUser = false;
        let seenTicks = 0;
        let clicks = 0;
        let lastClick = 0;

        const labelOf = (el) => el.textContent || el.getAttribute('aria-label') || '';
        const isVisible = (el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
        };

        // A manual logout inside the app must stay a logout.
        document.addEventListener('click', (e) => {
            if (!e.isTrusted) return;
            const hit = document.elementsFromPoint(e.clientX, e.clientY).some((el) =>
                el.tagName === 'FLT-SEMANTICS' && el.getAttribute('role') === 'button' && LOGOUT_LABEL.test(labelOf(el)));
            if (hit) {
                loggedOutByUser = true;
                log('manual logout, staying passive on this page');
            }
        }, true);

        function press(el, full) {
            if (full) {
                const r = el.getBoundingClientRect();
                const init = {
                    bubbles: true, cancelable: true, composed: true, button: 0,
                    clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
                    pointerId: 1, pointerType: 'mouse', isPrimary: true,
                };
                el.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
                el.dispatchEvent(new MouseEvent('mousedown', { ...init, buttons: 1 }));
                el.dispatchEvent(new PointerEvent('pointerup', init));
                el.dispatchEvent(new MouseEvent('mouseup', init));
            }
            el.click();
        }

        const timer = setInterval(() => {
            if (!LOGIN_PATH.test(location.pathname)) { seenTicks = 0; return; }
            if (passive || loggedOutByUser) return;

            if (cameFromMicrosoft && Date.now() - start < MS_GUARD_MS) {
                passive = true;
                return log('login screen right after coming back from Microsoft, staying passive');
            }

            if (clicks >= MAX_CLICKS_PER_PAGE) {
                clearInterval(timer);
                return log('clicked several times without effect, giving up');
            }
            if (Date.now() - lastClick < CLICK_GAP_MS) return;
            if (attemptsWithin('myuap', 5 * 60 * 1000) >= 4) return; // safety fuse across page loads

            const placeholder = document.querySelector('flt-semantics-placeholder');
            if (placeholder) {
                placeholder.click(); // "Enable accessibility", tree is built asynchronously
                return;
            }

            const button = [...document.querySelectorAll('flt-semantics[role="button"]')]
                .find((b) => isVisible(b) && LOGIN_LABEL.test(labelOf(b)));
            if (!button) { seenTicks = 0; return; }
            if (++seenTicks < MIN_SEEN_TICKS) return;

            clicks++;
            lastClick = Date.now();
            recordAttempt('myuap');
            log('clicking login button (attempt ' + clicks + ')');
            press(button, clicks > 1);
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
        setTimeout(stop, 60 * 1000); // slow networks / "Anmeldung wird versucht" can take a while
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
