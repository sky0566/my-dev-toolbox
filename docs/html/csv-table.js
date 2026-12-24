/* Delimiter sniffing and RFC 4180 style parsing for CSV / TSV text. */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.CsvTable = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var SNIFF_ROWS = 200;
    var AUTO_DELIMITERS = ['\t', ',', ';'];
    var ALL_DELIMITERS = ['\t', ',', ';', '|'];
    var MARKDOWN_START = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|~~~|\|)/;

    // Reads rows of fields. Quoted fields may contain the delimiter, line breaks and doubled quotes.
    function parse(text, delimiter, limit) {
        var rows = [];
        var row = [];
        var length = text.length;
        var split = (delimiter || ',').charCodeAt(0);
        var i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
        var code, start, value, quote;

        function endRow() {
            if (row.length > 1 || row[0] !== '') rows.push(row);
            row = [];
        }

        while (i <= length) {
            value = '';
            if (text.charCodeAt(i) === 34) {
                i++;
                for (;;) {
                    quote = text.indexOf('"', i);
                    if (quote < 0) {
                        value += text.slice(i);
                        i = length;
                        break;
                    }
                    value += text.slice(i, quote);
                    i = quote + 1;
                    if (text.charCodeAt(i) !== 34) break;
                    value += '"';
                    i++;
                }
            }
            start = i;
            while (i < length) {
                code = text.charCodeAt(i);
                if (code === split || code === 10 || code === 13) break;
                i++;
            }
            row.push(value + text.slice(start, i));
            if (i >= length) break;
            if (text.charCodeAt(i) === split) {
                i++;
                continue;
            }
            if (text.charCodeAt(i) === 13 && text.charCodeAt(i + 1) === 10) i++;
            i++;
            endRow();
            if (limit && rows.length >= limit) return rows;
            if (i >= length) break;
        }
        if (row.length) endRow();
        return rows;
    }

    function isNumeric(value) {
        return value.trim() !== '' && isFinite(Number(value));
    }

    // How well a delimiter explains the sample: the column count, and whether every row agrees on it.
    function measure(text, delimiter) {
        var rows = parse(text, delimiter, SNIFF_ROWS);
        if (!rows.length) return { columns: 0, regular: false, rows: rows };
        var columns = rows[0].length;
        var complete = rows.length < SNIFF_ROWS;
        var regular = columns > 1;
        for (var i = 1; i < rows.length && regular; i++) {
            var last = complete && i === rows.length - 1;
            if (rows[i].length !== columns && !(last && rows[i].length < columns)) regular = false;
        }
        return { columns: columns, regular: regular, rows: rows, delimiter: delimiter };
    }

    // Prose and code also contain commas; real tables rarely put a space after most of them.
    function looksLikeProse(sample) {
        var rows = sample.rows;
        var spaced = 0;
        var total = 0;
        var emptyTail = 0;
        for (var i = 0; i < rows.length; i++) {
            if (MARKDOWN_START.test(rows[i][0])) return true;
            for (var j = 1; j < rows[i].length; j++) {
                total++;
                if (rows[i][j].charAt(0) === ' ') spaced++;
            }
            if (rows[i][rows[i].length - 1] === '') emptyTail++;
        }
        if (sample.delimiter === '\t') return false;
        if (rows.length < 3 && sample.columns < 3) return true;
        if (sample.delimiter === ';' && emptyTail === rows.length) return true;
        return spaced * 2 > total;
    }

    function guessHeader(rows) {
        if (rows.length < 2) return false;
        var seen = {};
        return rows[0].every(function (name) {
            var key = '$' + name.trim().toLowerCase();
            if (key === '$' || seen[key] || isNumeric(name)) return false;
            seen[key] = true;
            return true;
        });
    }

    // options.force: the caller already knows this is a table, so pick the best delimiter instead of giving up.
    // options.delimiter: use this delimiter without sniffing.
    function analyse(text, options) {
        options = options || {};
        var delimiter = options.delimiter || null;
        if (!delimiter) {
            var best = null;
            (options.force ? ALL_DELIMITERS : AUTO_DELIMITERS).forEach(function (candidate) {
                var sample = measure(text, candidate);
                if (!sample.regular || sample.rows.length < 2) return;
                if (!options.force && looksLikeProse(sample)) return;
                if (!best || sample.columns > best.columns) best = sample;
            });
            if (best) delimiter = best.delimiter;
            else if (!options.force) return null;
            else {
                var firstLine = text.slice(0, 20000).split(/\r?\n/)[0];
                var most = 0;
                delimiter = ',';
                ALL_DELIMITERS.forEach(function (candidate) {
                    var count = firstLine.split(candidate).length - 1;
                    if (count > most) {
                        most = count;
                        delimiter = candidate;
                    }
                });
            }
        }
        var rows = parse(text, delimiter);
        if (!rows.length) return null;
        var columns = 0;
        for (var i = 0; i < rows.length; i++) if (rows[i].length > columns) columns = rows[i].length;
        return { delimiter: delimiter, rows: rows, columns: columns, header: guessHeader(rows) };
    }

    function stringify(rows, delimiter) {
        delimiter = delimiter || ',';
        var special = new RegExp('["\\r\\n' + (delimiter === '|' ? '\\|' : delimiter) + ']|^\\s|\\s$');
        return rows.map(function (row) {
            return row.map(function (value) {
                return special.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
            }).join(delimiter);
        }).join('\n') + '\n';
    }

    return { parse: parse, analyse: analyse, stringify: stringify, isNumeric: isNumeric };
});
