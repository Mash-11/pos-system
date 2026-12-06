/* Ronin Chopsticks POS - shared app shell
 * Loaded on every signed-in page. Handles: session checks, one consistent
 * navigation (sidebar on desktop, tab bar on phones), role-based access,
 * safe HTML escaping, lazy script loading and toasts. */
(function () {
    'use strict';

    var TOKEN_KEY = 'pos_token';
    var USER_KEY = 'pos_user';
    var page = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
    var isLogin = page === '' || page === 'index.html';

    function readUser() {
        try { return JSON.parse(localStorage.getItem(USER_KEY) || '{}'); } catch (e) { return {}; }
    }

    function tokenExpired(token) {
        try {
            var payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
            return payload.exp && payload.exp * 1000 < Date.now();
        } catch (e) { return true; }
    }

    function signOut(reason) {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
        location.replace('index.html' + (reason ? '?' + reason : ''));
    }
    window.posSignOut = signOut;

    var token = localStorage.getItem(TOKEN_KEY);
    var user = readUser();

    if (!isLogin && (!token || tokenExpired(token))) {
        signOut(token ? 'expired=1' : '');
        return;
    }

    // ── Pages each role may open ──
    var ACCESS = {
        'dashboard.html': ['admin', 'manager'],
        'products.html':  ['admin', 'manager'],
        'inventory.html': ['admin', 'manager'],
        'reports.html':   ['admin', 'manager'],
        'users.html':     ['admin'],
        'pos.html':       ['admin', 'manager', 'cashier'],
        'customers.html': ['admin', 'manager', 'cashier'],
        'receipts.html':  ['admin', 'manager', 'cashier'],
        'settings.html':  ['admin', 'manager', 'cashier']
    };
    if (!isLogin && ACCESS[page] && ACCESS[page].indexOf(user.role) === -1) {
        location.replace(user.role === 'cashier' ? 'pos.html' : 'dashboard.html');
        return;
    }

    // ── Expired or revoked sessions: send the user back to sign in ──
    var nativeFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
        return nativeFetch(input, init).then(function (res) {
            var url = typeof input === 'string' ? input : (input && input.url) || '';
            if (res.status === 401 && /\/api\//.test(url) && !/\/api\/auth\/login/.test(url) && !isLogin) {
                signOut('expired=1');
            }
            return res;
        });
    };

    // ── Helpers available to every page ──
    window.esc = function (value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    };

    window.formatMoney = function (value) {
        var n = Number(value) || 0;
        return 'GHS ' + n.toLocaleString('en-GH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    var scriptCache = {};
    window.loadScript = function (src) {
        if (!scriptCache[src]) {
            scriptCache[src] = new Promise(function (resolve, reject) {
                var s = document.createElement('script');
                s.src = src;
                s.async = true;
                s.onload = resolve;
                s.onerror = function () { delete scriptCache[src]; reject(new Error('Could not load ' + src)); };
                document.head.appendChild(s);
            });
        }
        return scriptCache[src];
    };

    window.notify = function (message, type) {
        var host = document.getElementById('appToasts');
        if (!host) {
            host = document.createElement('div');
            host.id = 'appToasts';
            host.className = 'app-toasts';
            host.setAttribute('role', 'status');
            host.setAttribute('aria-live', 'polite');
            document.body.appendChild(host);
        }
        var el = document.createElement('div');
        el.className = 'app-toast ' + (type === 'error' ? 'is-error' : 'is-success');
        el.textContent = message;
        host.appendChild(el);
        setTimeout(function () { el.classList.add('is-leaving'); setTimeout(function () { el.remove(); }, 300); }, 3500);
    };

    if (isLogin) return;

    // ── Navigation ──
    var ICONS = {
        dashboard: 'M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-6 0a1 1 0 001-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 001 1m-6 0h6',
        pos: 'M9 7H6a2 2 0 00-2 2v9a2 2 0 002 2h12a2 2 0 002-2V9a2 2 0 00-2-2h-3m-1-4H8m4 0v4m0-4a1 1 0 110 2 1 1 0 010-2z',
        products: 'M20 7l-8-4-8 4m16 0l-8 4m8-4v10l-8 4m0-10L4 7m8 4v10',
        inventory: 'M9 19v-6a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2a2 2 0 002-2zm0 0V9a2 2 0 012-2h2a2 2 0 012 2v10m-6 0a2 2 0 002 2h2a2 2 0 002-2m0 0V5a2 2 0 012-2h2a2 2 0 012 2v14a2 2 0 01-2 2h-2a2 2 0 01-2-2z',
        customers: 'M17 20h5v-2a3 3 0 00-5.356-1.857M17 20H7m10 0v-2c0-.656-.126-1.283-.356-1.857M7 20H2v-2a3 3 0 015.356-1.857M7 20v-2c0-.656.126-1.283.356-1.857m0 0a5.002 5.002 0 019.288 0M15 7a3 3 0 11-6 0 3 3 0 016 0z',
        reports: 'M9 17v-2m3 2v-4m3 4v-6m2 10H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z',
        receipts: 'M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z',
        users: 'M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z',
        settings: 'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065zM15 12a3 3 0 11-6 0 3 3 0 016 0z',
        more: 'M4 6h16M4 12h16M4 18h16',
        logout: 'M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1',
        theme: 'M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z'
    };

    var NAV = [
        { href: 'dashboard.html', label: 'Dashboard', short: 'Home', icon: 'dashboard', section: 'Main' },
        { href: 'pos.html', label: 'POS Terminal', short: 'POS', icon: 'pos', section: 'Main' },
        { href: 'products.html', label: 'Products', short: 'Products', icon: 'products', section: 'Main' },
        { href: 'inventory.html', label: 'Inventory', short: 'Stock', icon: 'inventory', section: 'Main' },
        { href: 'customers.html', label: 'Customers', short: 'Customers', icon: 'customers', section: 'Main' },
        { href: 'reports.html', label: 'Reports', short: 'Reports', icon: 'reports', section: 'Insights' },
        { href: 'receipts.html', label: 'Receipts', short: 'Receipts', icon: 'receipts', section: 'Insights' },
        { href: 'users.html', label: 'Users', short: 'Users', icon: 'users', section: 'Admin' },
        { href: 'settings.html', label: 'Settings', short: 'Settings', icon: 'settings', section: 'Admin' }
    ].filter(function (item) { return (ACCESS[item.href] || []).indexOf(user.role) !== -1; });

    var TABS = user.role === 'cashier'
        ? ['pos.html', 'customers.html', 'receipts.html']
        : ['dashboard.html', 'pos.html', 'inventory.html', 'reports.html'];

    function svg(name, size) {
        size = size || 20;
        return '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" width="' + size + '" height="' + size + '" aria-hidden="true">' +
            '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8" d="' + ICONS[name] + '"/></svg>';
    }

    function buildSidebar() {
        var nav = document.querySelector('.sidebar-nav');
        if (!nav) return;
        var html = '';
        var section = '';
        NAV.forEach(function (item) {
            if (item.section !== section) {
                section = item.section;
                html += '<p class="nav-label">' + section + '</p>';
            }
            html += '<a href="' + item.href + '" class="nav-item' + (item.href === page ? ' active' : '') + '"' +
                (item.href === page ? ' aria-current="page"' : '') + '>' + svg(item.icon) + '<span>' + item.label + '</span></a>';
        });
        nav.innerHTML = html;

        var avatar = document.getElementById('userAvatar');
        var name = document.getElementById('userName');
        var role = document.getElementById('userRole');
        if (avatar) avatar.textContent = (user.username || 'U').charAt(0).toUpperCase();
        if (name) name.textContent = user.username || 'User';
        if (role) role.textContent = user.role || '';
    }

    function buildTabBar() {
        document.querySelectorAll('.bottom-nav').forEach(function (el) { el.remove(); });
        // POS terminal's floating desktop nav: same role-filtered links as everywhere else.
        var posNav = document.querySelector('.pos-nav');
        if (posNav) {
            posNav.innerHTML = NAV.filter(function (i) { return i.href !== 'settings.html' && i.href !== 'users.html'; }).map(function (item) {
                return '<a href="' + item.href + '"' + (item.href === page ? ' class="active"' : '') + '>' + item.short + '</a>';
            }).join('');
        }

        var bar = document.createElement('nav');
        bar.className = 'tabbar';
        bar.setAttribute('aria-label', 'Main navigation');
        var html = '';
        NAV.filter(function (i) { return TABS.indexOf(i.href) !== -1; }).forEach(function (item) {
            html += '<a href="' + item.href + '" class="tabbar-item' + (item.href === page ? ' active' : '') + '">' +
                svg(item.icon, 22) + '<span>' + item.short + '</span></a>';
        });
        html += '<button type="button" class="tabbar-item" id="tabbarMore" aria-haspopup="dialog">' + svg('more', 22) + '<span>More</span></button>';
        bar.innerHTML = html;
        document.body.appendChild(bar);

        var sheet = document.createElement('div');
        sheet.className = 'more-sheet';
        sheet.id = 'moreSheet';
        sheet.setAttribute('role', 'dialog');
        sheet.setAttribute('aria-modal', 'true');
        sheet.setAttribute('aria-label', 'More');
        var links = NAV.filter(function (i) { return TABS.indexOf(i.href) === -1; }).map(function (item) {
            return '<a href="' + item.href + '" class="more-link' + (item.href === page ? ' active' : '') + '">' + svg(item.icon) + '<span>' + item.label + '</span></a>';
        }).join('');
        sheet.innerHTML =
            '<div class="more-backdrop" data-close></div>' +
            '<div class="more-panel">' +
                '<div class="more-handle"></div>' +
                '<div class="more-user"><div class="user-avatar">' + window.esc((user.username || 'U').charAt(0).toUpperCase()) + '</div>' +
                '<div><div class="more-user-name">' + window.esc(user.username || 'User') + '</div><div class="more-user-role">' + window.esc(user.role || '') + '</div></div></div>' +
                '<div class="more-links">' + links +
                    '<button type="button" class="more-link" id="moreTheme">' + svg('theme') + '<span>Switch appearance</span></button>' +
                    '<button type="button" class="more-link is-danger" id="moreLogout">' + svg('logout') + '<span>Sign out</span></button>' +
                '</div>' +
            '</div>';
        document.body.appendChild(sheet);

        function close() { sheet.classList.remove('open'); document.documentElement.classList.remove('no-scroll'); }
        document.getElementById('tabbarMore').addEventListener('click', function () {
            sheet.classList.add('open');
            document.documentElement.classList.add('no-scroll');
        });
        sheet.addEventListener('click', function (e) { if (e.target.hasAttribute('data-close')) close(); });
        document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
        document.getElementById('moreLogout').addEventListener('click', function () { signOut(''); });
        document.getElementById('moreTheme').addEventListener('click', function () {
            if (typeof window.toggleTheme === 'function') window.toggleTheme();
            close();
        });
    }

    // Every page's own logout() goes through the same sign-out.
    window.logout = function () { signOut(''); };

    function init() {
        buildSidebar();
        buildTabBar();
        document.documentElement.classList.add('app-ready');
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();
