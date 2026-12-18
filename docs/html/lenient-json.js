/*
 * Tolerant JSON / JSON Lines reader.
 *
 * LenientJSON.parse(text) -> { records, repairs, error }
 *   records: [{ line, value }] or [{ line, error, raw }] for unreadable records; null when the text is not JSON
 *   repairs: { description: count } for everything that strict JSON would have rejected
 *   error:   { message, pos, line, column } when the text starts like JSON but cannot be read
 *
 * Strict JSON.parse is always tried first, so valid input is never reinterpreted.
 *
 * Integers outside the safe range are kept exact as BigInt where the engine allows it;
 * LenientJSON.stringify writes them back digit for digit.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.LenientJSON = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var MAX_DEPTH = 2000;
    var EXOTIC_SPACE = /[\s\u200B-\u200D\u2060\uFEFF]/;
    var NUMBER = /[+-]?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|Infinity|NaN)/y;
    var STRICT_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
    var WORD = /[A-Za-z_$][\w$]*/y;
    var BARE_KEY = /[A-Za-z_$][\w$.-]*|\d+/y;
    var WORD_CHAR = /[\w$]/;
    var STARTS_LIKE_JSON = /^[\s\uFEFF]*[\[{]/;
    var FENCED = /^\s*```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/;
    var LITERALS = { 'true': true, 'false': false, 'null': null };
    var LOOSE_LITERALS = { True: true, False: false, None: null, TRUE: true, FALSE: false, NULL: null, undefined: null };
    var QUOTES = {
        '"': '"',
        "'": "'",
        '\u201C': '\u201C\u201D',
        '\u201D': '\u201C\u201D',
        '\u2018': '\u2018\u2019',
        '\u2019': '\u2018\u2019'
    };
    var SIMPLE_ESCAPES = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
    var has = Object.prototype.hasOwnProperty;
    var INTEGER = /^-?\d+$/;
    var LONG_DIGITS = /\d{16}/;
    var LOSSLESS = typeof BigInt === 'function' && typeof JSON.rawJSON === 'function' && (function () {
        try {
            return JSON.parse('1', function (key, value, context) { return context && context.source; }) === '1';
        } catch (e) {
            return false;
        }
    })();
    var sawBigInt = false;

    function reviveBigInt(key, value, context) {
        if (typeof value === 'number' && !Number.isSafeInteger(value) && INTEGER.test(context.source)) {
            sawBigInt = true;
            return BigInt(context.source);
        }
        return value;
    }

    function parseStrict(text) {
        return LOSSLESS && LONG_DIGITS.test(text) ? JSON.parse(text, reviveBigInt) : JSON.parse(text);
    }

    function writeBigInt(key, value) {
        return typeof value === 'bigint' ? JSON.rawJSON(String(value)) : value;
    }

    function stringify(value, indent) {
        return JSON.stringify(value, sawBigInt ? writeBigInt : null, indent);
    }

    function ParseError(message, pos) {
        this.message = message;
        this.pos = pos;
    }

    function Parser(text) {
        this.text = text;
        this.pos = 0;
        this.end = text.length;
        this.repairs = {};
        this.allowTruncate = true;
    }

    Parser.prototype.note = function (kind) {
        this.repairs[kind] = (this.repairs[kind] || 0) + 1;
    };

    Parser.prototype.fail = function (message, at) {
        throw new ParseError(message, at === undefined ? this.pos : at);
    };

    Parser.prototype.truncated = function (value) {
        if (!this.allowTruncate) this.fail('Unexpected end of input');
        this.note('input ended early, open brackets or quotes closed');
        return value;
    };

    Parser.prototype.skipSpace = function () {
        var text = this.text;
        while (this.pos < this.end) {
            var c = text.charCodeAt(this.pos);
            if (c === 32 || c === 10 || c === 13 || c === 9) {
                this.pos++;
            } else if (c === 47 && text.charCodeAt(this.pos + 1) === 47) {
                var newline = text.indexOf('\n', this.pos);
                this.pos = newline < 0 || newline > this.end ? this.end : newline;
                this.note('comment');
            } else if (c === 47 && text.charCodeAt(this.pos + 1) === 42) {
                var close = text.indexOf('*/', this.pos + 2);
                this.pos = close < 0 || close + 2 > this.end ? this.end : close + 2;
                this.note('comment');
            } else if (c < 32 || (c > 127 && EXOTIC_SPACE.test(text.charAt(this.pos)))) {
                this.pos++;
                this.note('non-standard whitespace');
            } else {
                break;
            }
        }
    };

    Parser.prototype.parseValue = function (depth) {
        var text = this.text;
        this.skipSpace();
        if (this.pos >= this.end) return this.truncated(null);
        var ch = text.charAt(this.pos);
        if (ch === '{') return this.parseObject(depth);
        if (ch === '[') return this.parseArray(depth);
        if (has.call(QUOTES, ch)) return this.parseQuoted(ch);

        NUMBER.lastIndex = this.pos;
        var match = NUMBER.exec(text);
        if (match && !WORD_CHAR.test(text.charAt(this.pos + match[0].length))) {
            this.pos += match[0].length;
            return this.toNumber(match[0]);
        }

        WORD.lastIndex = this.pos;
        match = WORD.exec(text);
        if (match) {
            var word = match[0];
            if (has.call(LITERALS, word)) {
                this.pos += word.length;
                return LITERALS[word];
            }
            if (has.call(LOOSE_LITERALS, word)) {
                this.pos += word.length;
                this.note('non-JSON literal (True/False/None/undefined)');
                return LOOSE_LITERALS[word];
            }
            this.fail('Unexpected token ' + JSON.stringify(word));
        }
        this.fail('Unexpected character ' + JSON.stringify(ch));
    };

    Parser.prototype.toNumber = function (raw) {
        if (/Infinity|NaN/.test(raw)) {
            this.note('NaN/Infinity replaced with null');
            return null;
        }
        if (STRICT_NUMBER.test(raw)) {
            var number = Number(raw);
            if (LOSSLESS && !Number.isSafeInteger(number) && INTEGER.test(raw)) {
                sawBigInt = true;
                return BigInt(raw);
            }
            return number;
        }
        this.note('non-standard number');
        if (/0x/i.test(raw)) {
            var magnitude = parseInt(raw.replace(/^[+-]/, ''), 16);
            return raw.charAt(0) === '-' ? -magnitude : magnitude;
        }
        return Number(raw);
    };

    Parser.prototype.parseQuoted = function (open) {
        if (open === "'") this.note('single-quoted string');
        else if (open !== '"') this.note('typographic quotes');
        return this.parseString(QUOTES[open]);
    };

    // A quote only ends the string when what follows could legally follow a string.
    Parser.prototype.quoteEndsString = function (at) {
        var text = this.text;
        var sawNewline = false;
        for (; at < this.end; at++) {
            var c = text.charCodeAt(at);
            if (c === 10 || c === 13) sawNewline = true;
            else if (c !== 32 && c !== 9) break;
        }
        if (at >= this.end) return true;
        var ch = text.charAt(at);
        if (ch === ',' || ch === '}' || ch === ']' || ch === ':') return true;
        if (ch === '/' && /[\/*]/.test(text.charAt(at + 1))) return true;
        return sawNewline && (ch === '{' || ch === '[' || has.call(QUOTES, ch));
    };

    Parser.prototype.parseString = function (closers) {
        var text = this.text;
        var out = '';
        this.pos++;
        var segment = this.pos;
        for (;;) {
            if (this.pos >= this.end) return this.truncated(out + text.slice(segment, this.pos));
            var c = text.charCodeAt(this.pos);
            if (c === 92) {
                out += text.slice(segment, this.pos) + this.readEscape();
                segment = this.pos;
            } else if (c < 32) {
                this.note('raw control character in string');
                this.pos++;
            } else if ((c === 34 || c === 39 || c > 8000) && closers.indexOf(text.charAt(this.pos)) >= 0) {
                if (this.quoteEndsString(this.pos + 1)) {
                    out += text.slice(segment, this.pos);
                    this.pos++;
                    return out;
                }
                this.note('unescaped quote inside string');
                this.pos++;
            } else {
                this.pos++;
            }
        }
    };

    Parser.prototype.readEscape = function () {
        var text = this.text;
        var next = this.pos + 1 < this.end ? text.charAt(this.pos + 1) : '';
        if (has.call(SIMPLE_ESCAPES, next)) {
            this.pos += 2;
            return SIMPLE_ESCAPES[next];
        }
        if (next === 'u') {
            var hex = text.substr(this.pos + 2, 4);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                this.pos += 6;
                return String.fromCharCode(parseInt(hex, 16));
            }
            var braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(text.substr(this.pos + 2, 8));
            if (braced && parseInt(braced[1], 16) <= 0x10FFFF) {
                this.pos += 2 + braced[0].length;
                this.note('non-standard escape (\\x, \\u{}, \\\', \\0)');
                return String.fromCodePoint(parseInt(braced[1], 16));
            }
        } else if (next === 'x') {
            var byte = text.substr(this.pos + 2, 2);
            if (/^[0-9a-fA-F]{2}$/.test(byte)) {
                this.pos += 4;
                this.note('non-standard escape (\\x, \\u{}, \\\', \\0)');
                return String.fromCharCode(parseInt(byte, 16));
            }
        } else if (next === "'" || next === '0' || next === 'v') {
            this.pos += 2;
            this.note('non-standard escape (\\x, \\u{}, \\\', \\0)');
            return next === "'" ? "'" : next === '0' ? '\0' : '\v';
        } else if (next === '\n' || next === '\r') {
            this.pos += next === '\r' && text.charAt(this.pos + 2) === '\n' ? 3 : 2;
            this.note('line continuation in string');
            return '';
        }
        // Unknown escape such as \d, \( or a Windows path: keep the backslash as written.
        this.pos += 1;
        this.note('invalid escape kept as literal backslash');
        return '\\';
    };

    function setMember(object, key, value) {
        if (key === '__proto__') {
            Object.defineProperty(object, key, { value: value, writable: true, enumerable: true, configurable: true });
        } else {
            object[key] = value;
        }
    }

    Parser.prototype.parseObject = function (depth) {
        var text = this.text;
        var object = {};
        var count = 0;
        var needComma = false;
        if (depth > MAX_DEPTH) this.fail('Nesting too deep');
        this.pos++;
        for (;;) {
            this.skipSpace();
            if (this.pos >= this.end) return this.truncated(object);
            var ch = text.charAt(this.pos);
            if (ch === '}') {
                if (count && !needComma) this.note('trailing comma');
                this.pos++;
                return object;
            }
            if (ch === ',') {
                if (!needComma) this.note('extra comma');
                needComma = false;
                this.pos++;
                continue;
            }
            if (needComma) this.note('missing comma');

            var key;
            if (has.call(QUOTES, ch)) {
                key = this.parseQuoted(ch);
            } else {
                BARE_KEY.lastIndex = this.pos;
                var match = BARE_KEY.exec(text);
                if (!match || this.pos + match[0].length > this.end) this.fail("Expected a property name or '}'");
                key = match[0];
                this.pos += key.length;
                this.note('unquoted key');
            }

            this.skipSpace();
            if (this.pos >= this.end) return this.truncated(object);
            if (text.charAt(this.pos) !== ':') this.fail("Expected ':' after property name");
            this.pos++;
            setMember(object, key, this.parseValue(depth + 1));
            count++;
            needComma = true;
        }
    };

    Parser.prototype.parseArray = function (depth) {
        var text = this.text;
        var array = [];
        var needComma = false;
        if (depth > MAX_DEPTH) this.fail('Nesting too deep');
        this.pos++;
        for (;;) {
            this.skipSpace();
            if (this.pos >= this.end) return this.truncated(array);
            var ch = text.charAt(this.pos);
            if (ch === ']') {
                if (array.length && !needComma) this.note('trailing comma');
                this.pos++;
                return array;
            }
            if (ch === ',') {
                if (!needComma) this.note('extra comma');
                needComma = false;
                this.pos++;
                continue;
            }
            if (needComma) this.note('missing comma');
            array.push(this.parseValue(depth + 1));
            needComma = true;
        }
    };

    // After a top-level value only a separator, a line break or the next record may follow.
    Parser.prototype.finishRecord = function () {
        var text = this.text;
        var sawComma = false;
        while (this.pos < this.end) {
            var c = text.charCodeAt(this.pos);
            if (c === 32 || c === 9 || c === 13) this.pos++;
            else if (c === 44 && !sawComma) { sawComma = true; this.pos++; }
            else break;
        }
        if (this.pos >= this.end) return;
        var ch = text.charAt(this.pos);
        if (ch !== '\n' && ch !== '{' && ch !== '[') this.fail('Unexpected text after JSON value');
    };

    function copyRepairs(repairs) {
        var copy = {};
        for (var kind in repairs) copy[kind] = repairs[kind];
        return copy;
    }

    function isBlank(c) {
        return c === 32 || c === 9 || c === 13 || c === 0xFEFF || c === 0xA0;
    }

    // One record (or several concatenated ones) per line. Returns null when the text is not shaped like that.
    function parseLines(text) {
        var ranges = [];
        var start = 0;
        var lineNumber = 0;
        for (;;) {
            var newline = text.indexOf('\n', start);
            var from = start;
            var to = newline < 0 ? text.length : newline;
            lineNumber++;
            while (from < to && isBlank(text.charCodeAt(from))) from++;
            while (to > from && isBlank(text.charCodeAt(to - 1))) to--;
            if (from < to) {
                var first = text.charAt(from);
                if (first !== '{' && first !== '[') return null;
                ranges.push(lineNumber, from, to);
            }
            if (newline < 0) break;
            start = newline + 1;
        }
        if (ranges.length < 6) return null;

        var parser = new Parser(text);
        var records = [];
        for (var i = 0; i < ranges.length; i += 3) {
            var line = ranges[i];
            var slice = text.slice(ranges[i + 1], ranges[i + 2]);
            try {
                records.push({ line: line, value: parseStrict(slice) });
                continue;
            } catch (strictError) {}

            var saved = copyRepairs(parser.repairs);
            var found = [];
            parser.pos = ranges[i + 1];
            parser.end = ranges[i + 2];
            parser.allowTruncate = i + 3 >= ranges.length;
            try {
                while (parser.pos < parser.end) {
                    found.push({ line: line, value: parser.parseValue(0) });
                    parser.finishRecord();
                    parser.skipSpace();
                }
                records.push.apply(records, found);
            } catch (e) {
                if (!(e instanceof ParseError)) throw e;
                if (!records.length) return null;
                parser.repairs = saved;
                records.push({ line: line, error: e.message + ' (column ' + (e.pos - ranges[i + 1] + 1) + ')', raw: slice });
            }
        }
        return { records: records, repairs: parser.repairs };
    }

    function nextRecordStart(text, start, errorPos) {
        function startsRecord(at) {
            var ch = text.charAt(at);
            return ch === '{' || ch === '[';
        }
        var lineStart = text.lastIndexOf('\n', errorPos - 1) + 1;
        if (lineStart > start && startsRecord(lineStart)) return lineStart;
        var newline = text.indexOf('\n', errorPos);
        while (newline >= 0) {
            if (startsRecord(newline + 1)) return newline + 1;
            newline = text.indexOf('\n', newline + 1);
        }
        return text.length;
    }

    // Any number of values back to back, each possibly spanning several lines.
    function parseStream(text) {
        var parser = new Parser(text);
        var records = [];
        var line = 1;
        var counted = 0;
        function lineAt(pos) {
            for (; counted < pos; counted++) if (text.charCodeAt(counted) === 10) line++;
            return line;
        }

        for (;;) {
            parser.skipSpace();
            if (parser.pos >= parser.end) break;
            var start = parser.pos;
            var saved = copyRepairs(parser.repairs);
            try {
                var ch = text.charAt(start);
                if (ch !== '{' && ch !== '[') parser.fail('Expected a JSON object or array');
                var value = parser.parseValue(0);
                parser.finishRecord();
                records.push({ line: lineAt(start), value: value });
            } catch (e) {
                if (!(e instanceof ParseError)) throw e;
                if (!records.length) return { error: e };
                parser.repairs = saved;
                var resume = nextRecordStart(text, start, e.pos);
                var before = text.slice(start, e.pos);
                records.push({
                    line: lineAt(start),
                    error: e.message + ' (line ' + (lineAt(start) + before.split('\n').length - 1) + ')',
                    raw: text.slice(start, resume).trim()
                });
                parser.pos = resume;
            }
        }
        return { records: records, repairs: parser.repairs };
    }

    function locate(text, error) {
        var before = text.slice(0, error.pos);
        return {
            message: error.message,
            pos: error.pos,
            line: before.split('\n').length,
            column: error.pos - before.lastIndexOf('\n')
        };
    }

    function nested(text, level, description, lineOffset) {
        var inner = analyse(text, level + 1);
        if (!inner.records) return null;
        inner.repairs[description] = 1;
        if (lineOffset) inner.records.forEach(function (record) { record.line += lineOffset; });
        return inner;
    }

    function analyse(text, level) {
        var value;
        var strict = true;
        try {
            value = parseStrict(text);
        } catch (e) {
            strict = false;
        }
        if (strict) {
            if (typeof value === 'string' && level < 2 && STARTS_LIKE_JSON.test(value)) {
                var unwrapped = nested(value, level, 'JSON was wrapped in a string', 0);
                if (unwrapped) return unwrapped;
            }
            return { records: [{ line: 1, value: value }], repairs: {}, error: null };
        }

        if (!STARTS_LIKE_JSON.test(text)) {
            var fenced = FENCED.exec(text);
            if (fenced && level < 2 && fenced[1].indexOf('\n```') < 0 && STARTS_LIKE_JSON.test(fenced[1])) {
                var inner = nested(fenced[1], level, 'Markdown code fence removed', 1);
                if (inner) return inner;
            }
            return { records: null, repairs: {}, error: null };
        }

        var result = parseLines(text) || parseStream(text);
        if (result.records) return { records: result.records, repairs: result.repairs, error: null };

        if (level < 2 && text.indexOf('\\"') >= 0) {
            var unescaped;
            try {
                unescaped = JSON.parse('"' + text.replace(/[\u0000-\u001f]/g, function (c) {
                    return '\\u' + ('000' + c.charCodeAt(0).toString(16)).slice(-4);
                }) + '"');
            } catch (e) {}
            if (typeof unescaped === 'string') {
                var plain = nested(unescaped, level, 'backslash-escaped JSON text unescaped', 0);
                if (plain) return plain;
            }
        }
        return { records: null, repairs: {}, error: locate(text, result.error) };
    }

    function parse(text) {
        return analyse(String(text).replace(/^\uFEFF/, ''), 0);
    }

    return { parse: parse, parseStrict: parseStrict, stringify: stringify };
});
