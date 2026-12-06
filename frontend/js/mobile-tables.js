/* Adds data-label attributes so tables can turn into cards on phones.
 * Batched with requestAnimationFrame so frequent re-renders stay cheap. */
(function () {
    var scheduled = false;

    function labelTables() {
        scheduled = false;
        document.querySelectorAll('table').forEach(function (table) {
            var headers = Array.prototype.map.call(table.querySelectorAll('thead th'), function (th) {
                return th.textContent.trim();
            });
            if (!headers.length) return;
            table.querySelectorAll('tbody tr').forEach(function (row) {
                Array.prototype.forEach.call(row.children, function (cell, index) {
                    if (headers[index] && !cell.hasAttribute('data-label')) {
                        cell.setAttribute('data-label', headers[index]);
                    }
                });
            });
        });
    }

    function schedule() {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(labelTables);
    }

    document.addEventListener('DOMContentLoaded', function () {
        schedule();
        document.querySelectorAll('tbody').forEach(function (tbody) {
            new MutationObserver(schedule).observe(tbody, { childList: true });
        });
    });
})();
