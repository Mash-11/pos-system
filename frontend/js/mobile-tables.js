(function () {
    function labelTables() {
        document.querySelectorAll('table').forEach(table => {
            const headers = Array.from(table.querySelectorAll('thead th')).map(th => th.textContent.trim());
            if (!headers.length) return;

            table.querySelectorAll('tbody tr').forEach(row => {
                Array.from(row.children).forEach((cell, index) => {
                    if (headers[index] && !cell.hasAttribute('data-label')) {
                        cell.setAttribute('data-label', headers[index]);
                    }
                });
            });
        });
    }

    document.addEventListener('DOMContentLoaded', labelTables);

    const observer = new MutationObserver(labelTables);
    observer.observe(document.documentElement, { childList: true, subtree: true });
})();
