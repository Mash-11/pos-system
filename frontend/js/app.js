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
        dashboard: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
        pos: '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
        products: '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="m7.5 4.27 9 5.15"/>',
        inventory: '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
        customers: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
        reports: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
        receipts: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M14 8H8"/><path d="M16 12H8"/><path d="M13 16H8"/>',
        users: '<circle cx="18" cy="15" r="3"/><circle cx="9" cy="7" r="4"/><path d="M10 15H6a4 4 0 0 0-4 4v2"/><path d="m21.7 16.4-.9-.3"/><path d="m15.2 13.9-.9-.3"/><path d="m16.6 18.7.3-.9"/><path d="m19.1 12.2.3-.9"/><path d="m19.6 18.7-.4-1"/><path d="m16.8 12.3-.4-1"/><path d="m14.3 16.6 1-.4"/><path d="m20.7 13.8 1-.4"/>',
        settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
        more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
        logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
        theme: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>'
    };
    window.ICON_SET = {
        users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
        package: '<path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z"/><path d="M12 22V12"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="m7.5 4.27 9 5.15"/>',
        pos: '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
        layers: '<path d="M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>',
        chart: '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
        dashboard: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
        settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
        logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
        receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M14 8H8"/><path d="M16 12H8"/><path d="M13 16H8"/>',
        search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
        banknote: '<rect width="20" height="12" x="2" y="6" rx="2"/><circle cx="12" cy="12" r="2"/><path d="M6 12h.01M18 12h.01"/>',
        usercog: '<circle cx="18" cy="15" r="3"/><circle cx="9" cy="7" r="4"/><path d="M10 15H6a4 4 0 0 0-4 4v2"/><path d="m21.7 16.4-.9-.3"/><path d="m15.2 13.9-.9-.3"/><path d="m16.6 18.7.3-.9"/><path d="m19.1 12.2.3-.9"/><path d="m19.6 18.7-.4-1"/><path d="m16.8 12.3-.4-1"/><path d="m14.3 16.6 1-.4"/><path d="m20.7 13.8 1-.4"/>',
        alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
        cart: '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
        wallet: '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/>',
        scan: '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><path d="M8 7v10"/><path d="M12 7v10"/><path d="M17 7v10"/>',
        x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
        check: '<path d="M20 6 9 17l-5-5"/>',
        clipboard: '<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
        user: '<circle cx="12" cy="8" r="5"/><path d="M20 21a8 8 0 0 0-16 0"/>',
        lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
        circlecheck: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
        globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
        store: '<path d="M15 21v-5a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v5"/><path d="M17.77 10.77A2.5 2.5 0 0 1 15.5 12 2.5 2.5 0 0 1 12 10.5 2.5 2.5 0 0 1 8.5 12a2.5 2.5 0 0 1-2.27-1.23"/><path d="M3 10.5V19a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-8.5"/><path d="M2 7h20l-2-4H4Z"/>',
        trending: '<path d="M22 7 13.5 15.5 8.5 10.5 2 17"/><path d="M16 7h6v6"/>',
        tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>',
        shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
        briefcase: '<path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><rect width="20" height="14" x="2" y="6" rx="2"/>',
        moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
        sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
        more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
        plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
        download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>'
    };
    window.icon = function (name, size) {
        size = size || 18;
        return '<svg class="ic" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (window.ICON_SET[name] || '') + '</svg>';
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
        return '<svg class="ic" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + ICONS[name] + '</svg>';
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
