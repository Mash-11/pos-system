const THEME_KEY = 'ronin_theme';

// Apply the saved theme before first paint so dark mode never flashes white.
(function () {
    try { if (localStorage.getItem(THEME_KEY) === 'dark') document.documentElement.classList.add('dark'); } catch (e) {}
})();

var THEME_ICONS = {
    moon: '<svg class="ic" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>',
    sun:  '<svg class="ic" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>'
};

function applyTheme(theme) {
    var dark = theme === 'dark';
    document.documentElement.classList.toggle('dark', dark);
    if (document.body) document.body.classList.toggle('dark', dark);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? '#09090b' : '#ffffff');
    localStorage.setItem(THEME_KEY, theme);
}

function initTheme() {
    var saved = localStorage.getItem(THEME_KEY) || 'light';
    applyTheme(saved);
    updateToggleBtn(saved);
}

function toggleTheme() {
    var next = (localStorage.getItem(THEME_KEY) || 'light') === 'light' ? 'dark' : 'light';
    applyTheme(next);
    updateToggleBtn(next);
}

function updateToggleBtn(theme) {
    var btn = document.getElementById('themeToggle');
    if (!btn) return;
    btn.innerHTML = theme === 'dark' ? THEME_ICONS.sun : THEME_ICONS.moon;
    btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    btn.title = btn.getAttribute('aria-label');
}

document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('themeToggle');
    var topbarRight = document.querySelector('.topbar-right');
    if (btn && topbarRight && btn.parentElement !== topbarRight) topbarRight.appendChild(btn);
    initTheme();
});
