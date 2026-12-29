(function () {
    'use strict';

    var PREFS_KEY = 'smart-formatter:prefs';
    var DEBOUNCE_MS = 180;
    var LARGE_INPUT_CHARS = 5000000;
    var HIGHLIGHT_LIMIT_CHARS = 2000000;
    var CHILD_CHUNK = 200;
    var RECORD_CHUNK = 500;
    var PREVIEW_CHARS = 400;
    var STRING_LIMIT = 3000;
    var AUTO_OPEN_ROWS = 1500;
    var AUTO_OPEN_SCAN = 50000;
    var EXPAND_ALL_NODES = 20000;
    var DEFAULT_SPLIT = 38;
    var VIEW_MIN_CHARS = 120;
    var CLAMP_LINES = 30;
    var CLAMP_CHARS = 3000;
    var DIFF_HIGHLIGHT_CHARS = 300000;
    var AUTO_HIGHLIGHT_CHARS = 20000;
    var CHAT_CHUNK = 40;
    var CHAT_SCAN = 50;
    var MATCH_LIMIT = 2000;
    var CSV_VALUE_LIMIT = 500;
    var CSV_CLAMP_CHARS = 300;
    var CSV_CLAMP_LINES = 6;
    var CODE_LANGUAGES = ['bash', 'cpp', 'css', 'diff', 'go', 'java', 'javascript', 'json', 'python', 'rust', 'sql', 'typescript', 'xml', 'yaml'];
    var VIEW_MODES = [['text', 'Text'], ['markdown', 'Markdown'], ['code', 'Code']];
    var TEXT_PART_TYPES = { text: true, input_text: true, output_text: true };
    var KNOWN_ROLES = { system: true, developer: true, user: true, assistant: true, tool: true, 'function': true };
    var CAN_HIGHLIGHT = typeof Highlight === 'function' && !!(window.CSS && CSS.highlights);
    var INDENT_WIDTH = { '2': '2ch', '4': '4ch', tab: '6ch' };

    function $(id) { return document.getElementById(id); }

    var ui = {
        workspace: $('workspace'), input: $('input'), output: $('output'), outline: $('outline'),
        badge: $('formatBadge'), docInfo: $('docInfo'), formatSelect: $('formatSelect'),
        jsonTools: $('jsonTools'), markdownTools: $('markdownTools'), indentSelect: $('indentSelect'),
        unescapeBtn: $('unescapeBtn'), outlineBtn: $('outlineBtn'), modeSwitch: $('modeSwitch'),
        splitter: $('splitter'), toTop: $('toTopBtn'), toast: $('toast'), fileInput: $('fileInput'),
        dropOverlay: $('dropOverlay'), pasteModal: $('pasteModal'), pasteArea: $('pasteArea')
    };

    var prefs = { mode: 'compare', theme: 'auto', indent: '2', unescape: true, outline: false, split: DEFAULT_SPLIT };
    try {
        var stored = JSON.parse(localStorage.getItem(PREFS_KEY)) || {};
        for (var name in prefs) if (typeof stored[name] === typeof prefs[name]) prefs[name] = stored[name];
    } catch (e) {}
    // The layout always starts side by side; switching to Read-only lasts for the visit only.
    prefs.mode = 'compare';
    var autoReadonly = false;

    function savePrefs() {
        try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {}
    }

    var state = { text: '', fileName: null, override: 'auto', detached: false, result: { format: 'empty' }, view: null };
    var formatTimer = 0;

    // ---------- helpers ----------

    function el(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function escapeHtml(text) {
        return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function formatCount(n) { return n.toLocaleString('en-US'); }

    function plural(n, word) { return formatCount(n) + ' ' + word + (n === 1 ? '' : 's'); }

    function isBox(value) { return value !== null && typeof value === 'object'; }

    var has = Object.prototype.hasOwnProperty;

    var toastTimer = 0;
    function toast(message) {
        ui.toast.textContent = message;
        ui.toast.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { ui.toast.classList.remove('show'); }, 1600);
    }

    function copyText(text, message) {
        function fallback() {
            var area = el('textarea');
            area.value = text;
            area.style.cssText = 'position:fixed;opacity:0';
            document.body.appendChild(area);
            area.select();
            var ok = false;
            try { ok = document.execCommand('copy'); } catch (e) {}
            area.remove();
            toast(ok ? message : 'Copy failed');
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () { toast(message); }, fallback);
        } else {
            fallback();
        }
    }

    // ---------- detection ----------

    var MARKDOWN_PATTERNS = [
        /^#{1,6}\s+/m,
        /\*\*[^*]+\*\*/,
        /\*[^*]+\*/,
        /^\s*[-*+]\s+/m,
        /^\s*\d+\.\s+/m,
        /\[.+\]\(.+\)/,
        /!\[.*\]\(.+\)/,
        /^```/m,
        /`[^`]+`/,
        /^>\s+/m,
        /^\|.+\|$/m,
        /^---+$/m,
        /~~[^~]+~~/,
        /\$\$[\s\S]+?\$\$/,
        /(?<![\\$\d])\$(?!\s)(?:[^$\\]|\\[\s\S]|\{[^}]*\})+?(?<!\s)\$(?![\d$])/,
        /^<(?:div|span|p|ul|ol|li|table|h[1-6]|section|article|details|blockquote|figure)[\s>\/]/im
    ];

    function looksLikeMarkdown(text) {
        return MARKDOWN_PATTERNS.some(function (pattern) { return pattern.test(text); });
    }

    // Decides whether unreadable text is broken JSON (show the error) or something else entirely.
    function looksLikeJson(text) {
        var trimmed = text.replace(/^[\s\uFEFF]+/, '');
        if (trimmed.charAt(0) === '{') return /^\{\s*(?:["'}\w$\u2018\u201C]|\/[\/*])/.test(trimmed);
        if (trimmed.charAt(0) !== '[') return false;
        if (/^\[[^\[\]{}\n]*\][ \t]*[^\s,\[{]/.test(trimmed)) return false;
        return /^\[\s*(?:[{\["'\]\d.+-]|(?:true|false|null)\s*[,\]])/i.test(trimmed);
    }

    function detect(text, override, fileName) {
        if (!text.trim()) return { format: 'empty' };
        if (override === 'markdown' || override === 'text') return { format: override };
        if (override === 'auto' && fileName && /\.(?:md|markdown|mdx)$/i.test(fileName)) return { format: 'markdown' };
        var tabFile = !!fileName && /\.(?:tsv|tab)$/i.test(fileName);
        if (override === 'csv' || (override === 'auto' && fileName && /\.(?:csv|tsv|tab)$/i.test(fileName))) {
            var forced = CsvTable.analyse(text, { force: true, delimiter: override === 'auto' && tabFile ? '\t' : null });
            if (forced) return csvResult(forced);
        }

        var parsed = LenientJSON.parse(text);
        if (parsed.records) {
            var bad = parsed.records.filter(function (record) { return 'error' in record; }).length;
            return { format: 'json', records: parsed.records, repairs: parsed.repairs, bad: bad };
        }
        if (override === 'json' || (parsed.error && looksLikeJson(text))) {
            return {
                format: 'json-error',
                error: parsed.error || { message: 'The text does not start with { or [', pos: 0, line: 1, column: 1 }
            };
        }
        var table = override === 'auto' && CsvTable.analyse(text);
        if (table) return csvResult(table);
        return { format: looksLikeMarkdown(text) ? 'markdown' : 'text' };
    }

    function csvResult(table) {
        return { format: 'csv', rows: table.rows, columns: table.columns, delimiter: table.delimiter, header: table.header };
    }

    function isRecordList(result) {
        return result.records.length !== 1 || result.bad > 0;
    }

    // ---------- JSON tree ----------

    function stringLooksLikeJson(text) {
        if (text.length < 2 || text.length > LARGE_INPUT_CHARS) return false;
        var first = /\S/.exec(text);
        if (!first || (first[0] !== '{' && first[0] !== '[')) return false;
        var last = text.charAt(text.trimEnd().length - 1);
        if (last !== '}' && last !== ']') return false;
        try { return isBox(LenientJSON.parseStrict(text)); } catch (e) { return false; }
    }

    function countLines(text) {
        var lines = 1;
        for (var at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) lines++;
        return lines;
    }

    function looksLikeDiff(text) {
        return /^(?:diff --git |@@ -\d+)/m.test(text);
    }

    function highlightCode(text) {
        if (!window.hljs) return null;
        try {
            if (looksLikeDiff(text)) {
                return text.length <= DIFF_HIGHLIGHT_CHARS ? hljs.highlight(text, { language: 'diff', ignoreIllegals: true }).value : null;
            }
            if (text.length > AUTO_HIGHLIGHT_CHARS) return null;
            return hljs.highlightAuto(text, CODE_LANGUAGES.filter(function (name) { return hljs.getLanguage(name); })).value;
        } catch (e) {
            return null;
        }
    }

    // A string shown as readable text, rendered Markdown or highlighted code.
    function stringView(text, mode) {
        var lines = countLines(text);
        var box = el('div', 'sview');
        var head = el('div', 'sview-head');
        var tabs = el('span', 'sview-tabs');
        var body = el('div', 'sview-body');

        function show(next) {
            body.textContent = '';
            if (next === 'markdown') {
                body.appendChild(markdownArticle(text, false).article);
            } else {
                var pre = el('pre', 'sview-pre');
                var html = next === 'code' ? highlightCode(text) : null;
                if (html === null) pre.textContent = text;
                else pre.innerHTML = html;
                body.appendChild(pre);
            }
            Array.prototype.forEach.call(tabs.children, function (tab) {
                tab.classList.toggle('active', tab._mode === next);
            });
        }

        VIEW_MODES.forEach(function (entry) {
            var tab = el('button', 'sview-tab', entry[1]);
            tab._mode = entry[0];
            tab._run = function () { show(entry[0]); };
            tabs.appendChild(tab);
        });
        var copy = el('button', 'pill', 'copy');
        copy.title = 'Copy this text';
        copy._run = function () { copyText(text, 'Text copied'); };
        head.appendChild(tabs);
        head.appendChild(copy);
        head.appendChild(el('span', 'sview-info', plural(lines, 'line') + ' \u00b7 ' + plural(text.length, 'char')));
        box.appendChild(head);
        box.appendChild(body);

        if (lines > CLAMP_LINES || text.length > CLAMP_CHARS) {
            var more = el('button', 'sview-more', 'Show all');
            more._run = function () {
                more.textContent = box.classList.toggle('clamped') ? 'Show all' : 'Show less';
            };
            box.classList.add('clamped');
            box.appendChild(more);
        }
        show(mode);
        return box;
    }

    function isChat(value) {
        var scan = Math.min(value.length, CHAT_SCAN);
        for (var i = 0; i < scan; i++) {
            var message = value[i];
            if (!isBox(message) || Array.isArray(message) || typeof message.role !== 'string') return false;
            if (!('content' in message) && !('tool_calls' in message)) return false;
        }
        return scan > 0;
    }

    function buildMessage(node, message, index) {
        if (!isBox(message) || Array.isArray(message)) {
            var plain = el('div', 'msg role-other');
            var loose = makeNode(null, message, true);
            loose._parent = node;
            loose._part = index;
            plain.appendChild(loose);
            return plain;
        }
        var role = String(message.role);
        var known = has.call(KNOWN_ROLES, role) ? role : 'other';
        var readable = known !== 'tool' && known !== 'function';
        var card = el('div', 'msg role-' + known);
        var head = el('div', 'msg-head');
        var meta = [];
        var anchor = { _parent: node, _part: index };
        ['name', 'tool_call_id'].forEach(function (key) {
            if (typeof message[key] === 'string' && message[key]) meta.push(message[key]);
        });
        head.appendChild(el('span', 'msg-role', role));
        head.appendChild(el('span', 'msg-meta', meta.join(' \u00b7 ')));
        head.appendChild(el('span', 'msg-no', '#' + index));
        card.appendChild(head);

        function addText(text) {
            if (text) card.appendChild(stringView(text, looksLikeDiff(text) ? 'code' : readable ? 'markdown' : 'text'));
        }
        function addNode(key, value, parent, part) {
            var holder = el('div', 'msg-extra');
            var child = makeNode(key, value, true);
            child._parent = parent;
            child._part = part;
            holder.appendChild(child);
            card.appendChild(holder);
            openNode(child, 2);
        }

        var content = message.content;
        if (typeof content === 'string') {
            addText(content);
        } else if (Array.isArray(content)) {
            var contentAnchor = { _parent: anchor, _part: 'content' };
            content.forEach(function (part, i) {
                if (typeof part === 'string') addText(part);
                else if (isBox(part) && typeof part.text === 'string' && has.call(TEXT_PART_TYPES, part.type)) addText(part.text);
                else addNode(null, part, contentAnchor, i);
            });
        } else if (content !== null && content !== undefined) {
            addNode('content', content, anchor, 'content');
        }
        Object.keys(message).forEach(function (key) {
            if (key === 'role' || key === 'content') return;
            if ((key === 'name' || key === 'tool_call_id') && typeof message[key] === 'string') return;
            addNode(key, message[key], anchor, key);
        });
        return card;
    }

    function appendMessages(node, from) {
        var messages = node._value;
        var to = Math.min(from + CHAT_CHUNK, messages.length);
        var fragment = document.createDocumentFragment();
        for (var i = from; i < to; i++) fragment.appendChild(buildMessage(node, messages[i], i));
        if (to < messages.length) {
            var left = messages.length - to;
            var more = el('button', 'more', 'Show ' + formatCount(Math.min(CHAT_CHUNK, left)) + ' more (' + formatCount(left) + ' left)');
            more._run = function () {
                more.remove();
                appendMessages(node, to);
            };
            fragment.appendChild(more);
        }
        node._chat.appendChild(fragment);
    }

    function toggleChat(node, button) {
        var on = node.classList.toggle('chat');
        button.textContent = on ? 'tree view' : 'chat view';
        openNode(node, 1);
        if (on && !node._chat) {
            node._chat = el('div', 'chat-list');
            node.insertBefore(node._chat, node._children);
            appendMessages(node, 0);
        }
    }

    // jq-style path of a tree node, e.g. .messages[3].tool_calls[0]["odd key"]
    function nodePath(node) {
        var path = '';
        for (var at = node; at; at = at._parent) {
            var part = at._part;
            if (part === undefined) continue;
            if (typeof part === 'number') path = '[' + part + ']' + path;
            else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(part)) path = '.' + part + path;
            else path = '[' + JSON.stringify(part) + ']' + path;
        }
        return path.charAt(0) === '.' ? path : '.' + path;
    }

    var rowTools = el('span', 'jtools');
    (function () {
        var path = el('button', 'pill', 'path');
        var value = el('button', 'pill', 'copy');
        path.title = 'Copy the path to this value';
        value.title = 'Copy this value (strings are copied unescaped)';
        function current() { return rowTools.parentNode && rowTools.parentNode.parentNode; }
        path._run = function () {
            var node = current();
            if (node) copyText(nodePath(node), 'Path copied');
        };
        value._run = function () {
            var node = current();
            if (!node) return;
            var data = node._data;
            copyText(typeof data === 'string' ? data : LenientJSON.stringify(data, 2), 'Value copied');
        };
        rowTools.appendChild(path);
        rowTools.appendChild(value);
    })();

    function replaceNode(node, replacement) {
        replacement._parent = node._parent;
        replacement._part = node._part;
        node.replaceWith(replacement);
    }

    function quoteString(text) {
        return prefs.unescape ? '"' + text + '"' : JSON.stringify(text);
    }

    function stringSpan(text) {
        var span = el('span', 'js');
        if (text.length <= STRING_LIMIT) {
            span.textContent = quoteString(text);
            return span;
        }
        span.textContent = quoteString(text.slice(0, STRING_LIMIT)).slice(0, -1);
        var more = el('button', 'pill', '+' + formatCount(text.length - STRING_LIMIT) + ' chars');
        more._run = function () { span.textContent = quoteString(text); };
        span.appendChild(more);
        return span;
    }

    function makeNode(key, value, last, origin) {
        var node = el('div', 'jn');
        var row = el('div', 'jr');
        var toggle = el('span', 'jt');
        var holder = el('span', 'jv');
        node._key = key;
        node._last = last;
        node._data = value;
        row.appendChild(toggle);
        if (key !== null) {
            row.appendChild(el('span', 'jk', JSON.stringify(key)));
            row.appendChild(el('span', 'jp', ': '));
        }
        row.appendChild(holder);
        node.appendChild(row);

        if (isBox(value)) {
            var isArray = Array.isArray(value);
            var size = isArray ? value.length : Object.keys(value).length;
            if (size) {
                node._value = value;
                node._size = size;
                node.classList.add('box');
                toggle.classList.add('tog');
                holder.appendChild(el('span', 'jb', isArray ? '[' : '{'));
                var summary = el('span', 'jsum');
                summary.appendChild(el('span', 'jell', '\u2026'));
                summary.appendChild(el('span', 'jb', isArray ? ']' : '}'));
                if (!last) summary.appendChild(el('span', 'jp', ','));
                summary.appendChild(el('span', 'jcount', plural(size, isArray ? 'item' : 'key')));
                holder.appendChild(summary);
            } else {
                holder.appendChild(el('span', 'jb', isArray ? '[]' : '{}'));
                if (!last) holder.appendChild(el('span', 'jp', ','));
            }
            if (size && isArray && isChat(value)) {
                var chat = el('button', 'pill', 'chat view');
                chat.title = 'Read these messages as a conversation';
                chat._run = function () { toggleChat(node, chat); };
                holder.appendChild(chat);
            }
            if (origin !== undefined) {
                var back = el('button', 'pill', 'show as string');
                back._run = function () { replaceNode(node, makeNode(key, origin, last)); };
                holder.appendChild(back);
            }
            return node;
        }

        if (typeof value === 'string') {
            holder.appendChild(stringSpan(value));
            if (!last) holder.appendChild(el('span', 'jp', ','));
            if (stringLooksLikeJson(value)) {
                var parseBtn = el('button', 'pill', 'parse JSON');
                parseBtn._run = function () {
                    var replacement = makeNode(key, LenientJSON.parseStrict(value), last, value);
                    replaceNode(node, replacement);
                    openNode(replacement, 2);
                };
                holder.appendChild(parseBtn);
            }
            if (value.length > VIEW_MIN_CHARS || value.indexOf('\n') >= 0) {
                var viewBtn = el('button', 'pill', 'view');
                viewBtn.title = 'Read this string as text, Markdown or code';
                viewBtn._run = function () {
                    if (node._view) {
                        node._view.remove();
                        node._view = null;
                    } else {
                        node._view = stringView(value, looksLikeDiff(value) ? 'code' : 'text');
                        node.appendChild(node._view);
                    }
                };
                holder.appendChild(viewBtn);
            }
        } else {
            var className = typeof value === 'number' || typeof value === 'bigint' ? 'jnum' : typeof value === 'boolean' ? 'jbool' : 'jnull';
            holder.appendChild(el('span', className, String(value)));
            if (!last) holder.appendChild(el('span', 'jp', ','));
        }
        return node;
    }

    function appendChildren(node, from, budget) {
        var value = node._value;
        var isArray = Array.isArray(value);
        var keys = isArray ? null : (node._keys || (node._keys = Object.keys(value)));
        var to = Math.min(from + CHILD_CHUNK, node._size);
        var fragment = document.createDocumentFragment();
        for (var i = from; i < to; i++) {
            var key = isArray ? null : keys[i];
            var child = makeNode(key, isArray ? value[i] : value[key], i === node._size - 1);
            child._parent = node;
            child._part = isArray ? i : key;
            fragment.appendChild(child);
        }
        if (budget) budget.left -= to - from;
        if (to < node._size) {
            var left = node._size - to;
            var more = el('button', 'more', 'Show ' + formatCount(Math.min(CHILD_CHUNK, left)) + ' more (' + formatCount(left) + ' left)');
            more._run = function () {
                more.remove();
                appendChildren(node, to);
            };
            fragment.appendChild(more);
        }
        node._children.appendChild(fragment);
    }

    function openNode(node, depth, budget) {
        if (!node._size) return;
        if (!node._children) {
            node._children = el('div', 'jch');
            var end = el('div', 'jr jend');
            end.appendChild(el('span', 'jt'));
            end.appendChild(el('span', 'jb', Array.isArray(node._value) ? ']' : '}'));
            if (!node._last) end.appendChild(el('span', 'jp', ','));
            node.appendChild(node._children);
            node.appendChild(end);
            appendChildren(node, 0, budget);
        }
        node.classList.add('open');
        if (depth <= 1) return;
        var children = node._children.children;
        for (var i = 0; i < children.length; i++) {
            if (budget && budget.left <= 0) return;
            openNode(children[i], depth - 1, budget);
        }
    }

    // How many levels can be opened before the view gets longer than AUTO_OPEN_ROWS rows.
    function autoDepth(value) {
        var level = [value];
        var rows = 0;
        var depth = 0;
        while (level.length) {
            var next = [];
            for (var i = 0; i < level.length; i++) {
                var box = level[i];
                var keys = Array.isArray(box) ? null : Object.keys(box);
                var size = keys ? keys.length : box.length;
                rows += size + 1;
                if (rows > AUTO_OPEN_ROWS) return Math.max(depth, 1);
                for (var j = 0; j < size && next.length < AUTO_OPEN_SCAN; j++) {
                    var child = keys ? box[keys[j]] : box[j];
                    if (isBox(child)) next.push(child);
                }
            }
            depth++;
            level = next;
        }
        return Math.max(depth, 1);
    }

    function highlightJson(json) {
        return escapeHtml(json).replace(/("(?:\\.|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g, function (match, _string, colon) {
            var className = 'json-number';
            if (match.charAt(0) === '"') className = colon ? 'json-key' : 'json-string';
            else if (match === 'null') className = 'json-null';
            else if (match === 'true' || match === 'false') className = 'json-boolean';
            return '<span class="' + className + '">' + match + '</span>';
        });
    }

    function indentArgument() {
        if (prefs.indent === 'compact') return undefined;
        return prefs.indent === 'tab' ? '\t' : Number(prefs.indent);
    }

    function recordLine(record) {
        return 'error' in record ? record.raw : LenientJSON.stringify(record.value);
    }

    function resultText() {
        var result = state.result;
        if (result.format === 'csv' && state.view && state.view.text) return state.view.text();
        if (result.format !== 'json') return state.text;
        if (isRecordList(result)) return result.records.map(recordLine).join('\n') + '\n';
        return LenientJSON.stringify(result.records[0].value, indentArgument());
    }

    function repairNotice(repairs) {
        var kinds = Object.keys(repairs);
        if (!kinds.length) return null;
        var notice = el('div', 'notice');
        notice.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.7 18-8-14a2 2 0 0 0-3.4 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
        var body = el('div', 'body', 'Not strictly valid JSON \u2014 read with these fixes: ');
        kinds.forEach(function (kind) {
            body.appendChild(el('span', 'tag', kind + (repairs[kind] > 1 ? ' \u00d7' + formatCount(repairs[kind]) : '')));
        });
        notice.appendChild(body);
        var close = el('button', 'close', '\u00d7');
        close.title = 'Dismiss';
        close._run = function () { notice.remove(); };
        notice.appendChild(close);
        return notice;
    }

    function renderJson(result) {
        var notice = repairNotice(result.repairs);
        if (notice) ui.output.appendChild(notice);

        if (prefs.indent === 'compact') {
            var text = resultText();
            var pre = el('pre', 'code');
            if (text.length <= HIGHLIGHT_LIMIT_CHARS) pre.innerHTML = highlightJson(text);
            else pre.textContent = text;
            ui.output.appendChild(pre);
            return;
        }

        if (isRecordList(result)) {
            renderRecords(result);
            return;
        }
        var tree = el('div', 'tree');
        var value = result.records[0].value;
        var root = makeNode(null, value, true);
        tree.appendChild(root);
        ui.output.appendChild(tree);
        if (isBox(value)) openNode(root, autoDepth(value));
        state.view = { roots: function () { return [root]; } };
    }

    // ---------- JSON Lines ----------

    function buildRecord(record) {
        var row = el('div', 'rec' + ('error' in record ? ' bad' : ''));
        var head = el('div', 'rec-head');
        var number = el('span', 'rec-no', String(record.line));
        number.title = 'Line ' + record.line;
        head.appendChild(el('span', 'jt tog'));
        head.appendChild(number);
        var preview = 'error' in record ? record.error + '  \u2014  ' + record.raw : LenientJSON.stringify(record.value);
        head.appendChild(el('span', 'rec-prev', preview.length > PREVIEW_CHARS ? preview.slice(0, PREVIEW_CHARS) + '\u2026' : preview));
        row.appendChild(head);
        row._record = record;
        return row;
    }

    function openRecord(row, budget) {
        if (!row._body) {
            var record = row._record;
            row._body = el('div', 'rec-body');
            if ('error' in record) {
                row._body.appendChild(el('pre', 'rec-raw', record.raw));
            } else {
                row._root = makeNode(null, record.value, true);
                row._body.appendChild(row._root);
                if (isBox(record.value)) openNode(row._root, autoDepth(record.value), budget);
            }
            row.appendChild(row._body);
        }
        row.classList.add('open');
    }

    function renderRecords(result) {
        var records = result.records;
        var bar = el('div', 'rec-bar');
        var filter = el('input', 'rec-filter');
        var count = el('span', 'rec-count');
        var list = el('div', 'records');
        var matches = records;
        var filterTimer = 0;
        filter.type = 'search';
        filter.placeholder = 'Filter records\u2026';
        filter.spellcheck = false;
        bar.appendChild(filter);
        bar.appendChild(count);
        ui.output.appendChild(bar);
        ui.output.appendChild(list);

        function append(from) {
            var to = Math.min(from + RECORD_CHUNK, matches.length);
            var fragment = document.createDocumentFragment();
            for (var i = from; i < to; i++) fragment.appendChild(buildRecord(matches[i]));
            if (to < matches.length) {
                var left = matches.length - to;
                var more = el('button', 'more', 'Show ' + formatCount(Math.min(RECORD_CHUNK, left)) + ' more (' + formatCount(left) + ' left)');
                more._run = function () {
                    more.remove();
                    append(to);
                };
                fragment.appendChild(more);
            }
            list.appendChild(fragment);
        }

        function refresh() {
            var query = filter.value.trim().toLowerCase();
            matches = !query ? records : records.filter(function (record) {
                if (record.search === undefined) record.search = recordLine(record).toLowerCase();
                return record.search.indexOf(query) >= 0;
            });
            var label = query ? formatCount(matches.length) + ' of ' + plural(records.length, 'record') : plural(records.length, 'record');
            if (result.bad) label += ' \u00b7 ' + formatCount(result.bad) + ' unreadable';
            count.textContent = label;
            list.textContent = '';
            if (matches.length) append(0);
            else list.appendChild(el('div', 'rec-none', 'No record contains \u201c' + filter.value.trim() + '\u201d.'));
            queueMatches();
        }

        filter.addEventListener('input', function () {
            clearTimeout(filterTimer);
            filterTimer = setTimeout(refresh, 200);
        });
        refresh();
        if (matches.length === 1) openRecord(list.firstChild);

        state.view = {
            list: list,
            query: function () { return filter.value.trim().toLowerCase(); },
            rows: function () { return list.querySelectorAll('.rec'); },
            roots: function () {
                return Array.prototype.map.call(list.querySelectorAll('.rec.open'), function (row) { return row._root; }).filter(Boolean);
            }
        };
    }

    // Marks filter hits in the visible records without touching the DOM.
    function updateMatches() {
        var query = state.view && state.view.query ? state.view.query() : '';
        if (!query) {
            CSS.highlights.delete('sf-match');
            return;
        }
        var marks = new Highlight();
        var walker = document.createTreeWalker(state.view.list, NodeFilter.SHOW_TEXT);
        var found = 0;
        for (var node = walker.nextNode(); node && found < MATCH_LIMIT; node = walker.nextNode()) {
            var text = node.nodeValue;
            var lower = text.toLowerCase();
            if (lower.length !== text.length) continue;
            for (var at = lower.indexOf(query); at >= 0 && found < MATCH_LIMIT; at = lower.indexOf(query, at + query.length)) {
                var range = new Range();
                range.setStart(node, at);
                range.setEnd(node, at + query.length);
                marks.add(range);
                found++;
            }
        }
        CSS.highlights.set('sf-match', marks);
    }

    var matchesQueued = false;
    function queueMatches() {
        if (!CAN_HIGHLIGHT || matchesQueued) return;
        matchesQueued = true;
        requestAnimationFrame(function () {
            matchesQueued = false;
            updateMatches();
        });
    }

    function expandAll() {
        if (!state.view) return;
        var budget = { left: EXPAND_ALL_NODES };
        if (state.view.rows) {
            var rows = state.view.rows();
            for (var i = 0; i < rows.length && budget.left > 0; i++) {
                openRecord(rows[i], budget);
                budget.left--;
            }
        }
        state.view.roots().forEach(function (root) {
            if (budget.left > 0) openNode(root, Infinity, budget);
        });
        if (budget.left <= 0) toast('Expanded the first ' + formatCount(EXPAND_ALL_NODES) + ' nodes');
        queueMatches();
    }

    function collapseAll() {
        if (!state.view) return;
        var keepRoot = !state.view.rows;
        ui.output.querySelectorAll('.jn.open, .rec.open').forEach(function (node) {
            if (keepRoot && node.parentNode.classList.contains('tree')) return;
            node.classList.remove('open');
        });
    }

    // ---------- JSON error ----------

    function renderJsonError(error) {
        var CONTEXT = 120;
        var lines = state.text.replace(/^\uFEFF/, '').split('\n');
        var box = el('div', 'error-box');
        box.appendChild(el('h3', '', 'This looks like JSON, but it could not be read'));
        box.appendChild(el('p', '', error.message + ' \u2014 line ' + formatCount(error.line) + ', column ' + formatCount(error.column)));
        var pre = el('pre');
        var first = Math.max(1, error.line - 2);
        var last = Math.min(lines.length, error.line + 2);
        var width = String(last).length;
        var offset = Math.max(0, error.column - 1 - CONTEXT);
        for (var n = first; n <= last; n++) {
            var row = el('div', n === error.line ? 'bad' : '');
            var text = lines[n - 1].replace(/\r$/, '');
            var shown = text.slice(offset, offset + CONTEXT * 2);
            row.appendChild(el('span', 'ln', String(n).padStart(width) + ' \u2502 '));
            row.appendChild(document.createTextNode((offset ? '\u2026' : '') + shown.replace(/\t/g, ' ') + (text.length > offset + CONTEXT * 2 ? '\u2026' : '')));
            pre.appendChild(row);
            if (n === error.line) {
                var pointer = el('div', 'caret');
                pointer.textContent = ' '.repeat(width + 3 + (offset ? 1 : 0) + error.column - 1 - offset) + '^';
                pre.appendChild(pointer);
            }
        }
        box.appendChild(pre);
        box.appendChild(el('p', 'hint', 'Not JSON? Pick Markdown or Plain text in the format menu at the top.'));
        ui.output.appendChild(box);
    }

    // ---------- CSV table ----------

    var csvMenu = null;

    function closeCsvMenu() {
        if (!csvMenu) return;
        csvMenu.remove();
        csvMenu = null;
    }

    // Turns "foo", ">10", "<=3.5", "!=0" or "1..9" typed in a column menu into a test for one value.
    function valueMatcher(query, numeric) {
        var compare = numeric && /^(>=|<=|!=|>|<|=)\s*(-?\d+(?:\.\d+)?)$/.exec(query);
        var range = numeric && /^(-?\d+(?:\.\d+)?)\s*\.\.\s*(-?\d+(?:\.\d+)?)$/.exec(query);
        if (compare) {
            var bound = Number(compare[2]);
            var test = {
                '>': function (n) { return n > bound; }, '>=': function (n) { return n >= bound; },
                '<': function (n) { return n < bound; }, '<=': function (n) { return n <= bound; },
                '=': function (n) { return n === bound; }, '!=': function (n) { return n !== bound; }
            }[compare[1]];
            return function (value) { return CsvTable.isNumeric(value) && test(Number(value)); };
        }
        if (range) {
            var low = Number(range[1]);
            var high = Number(range[2]);
            return function (value) { return CsvTable.isNumeric(value) && Number(value) >= low && Number(value) <= high; };
        }
        var needle = query.toLowerCase();
        return function (value) { return value.toLowerCase().indexOf(needle) >= 0; };
    }

    function renderCsv(result) {
        var all = result.rows;
        var width = result.columns;
        var collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
        var filters = {};
        var sort = null;
        var shown = [];
        var numeric = [];
        var searchCache = [];
        var filterTimer = 0;

        var view = el('div', 'csv-view');
        var bar = el('div', 'rec-bar');
        var search = el('input', 'rec-filter');
        var count = el('span', 'rec-count');
        var headerLabel = el('label', 'csv-option');
        var headerBox = el('input');
        var clear = el('button', 'btn outline csv-clear', 'Clear filters');
        var wrap = el('div', 'csv-wrap');
        var table = el('table', 'csv-table');
        var thead = el('thead');
        var tbody = el('tbody');
        search.type = 'search';
        search.placeholder = 'Search all columns\u2026';
        search.spellcheck = false;
        headerBox.type = 'checkbox';
        headerBox.checked = result.header;
        headerLabel.appendChild(headerBox);
        headerLabel.appendChild(document.createTextNode('First row is header'));
        bar.appendChild(search);
        bar.appendChild(count);
        bar.appendChild(clear);
        bar.appendChild(el('span', 'spacer'));
        bar.appendChild(headerLabel);
        table.appendChild(thead);
        table.appendChild(tbody);
        wrap.appendChild(table);
        view.appendChild(bar);
        view.appendChild(wrap);
        ui.output.classList.add('grid');
        ui.output.appendChild(view);

        function first() { return result.header ? 1 : 0; }
        function cell(row, column) { var value = all[row][column]; return value === undefined ? '' : value; }
        function columnName(column) { return result.header && cell(0, column).trim() ? cell(0, column) : 'Column ' + (column + 1); }

        function isNumericColumn(column) {
            if (numeric[column] === undefined) {
                var any = false;
                var ok = true;
                for (var i = first(); i < all.length && ok; i++) {
                    var value = cell(i, column);
                    if (value === '') continue;
                    any = true;
                    ok = CsvTable.isNumeric(value);
                }
                numeric[column] = any && ok;
            }
            return numeric[column];
        }

        function passes(row, skip, query) {
            for (var column in filters) {
                if (Number(column) !== skip && !filters[column].has(cell(row, Number(column)))) return false;
            }
            if (!query) return true;
            if (searchCache[row] === undefined) searchCache[row] = all[row].join('\n').toLowerCase();
            return searchCache[row].indexOf(query) >= 0;
        }

        function query() { return search.value.trim().toLowerCase(); }

        function compareValues(column) {
            var numbers = isNumericColumn(column);
            return function (a, b) {
                if (a === b) return 0;
                if (a === '') return 1;
                if (b === '') return -1;
                return numbers ? Number(a) - Number(b) : collator.compare(a, b);
            };
        }

        function compute() {
            var text = query();
            shown = [];
            for (var i = first(); i < all.length; i++) if (passes(i, -1, text)) shown.push(i);
            if (!sort) return;
            var compare = compareValues(sort.column);
            var direction = sort.descending ? -1 : 1;
            var column = sort.column;
            shown.sort(function (a, b) {
                var x = cell(a, column);
                var y = cell(b, column);
                // Blank cells stay at the bottom in both directions, as in a spreadsheet.
                if (x === '' || y === '') return compare(x, y) || a - b;
                return direction * compare(x, y) || a - b;
            });
        }

        function buildRow(row) {
            var tr = el('tr');
            tr.appendChild(el('td', 'csv-no', String(row + 1)));
            for (var column = 0; column < width; column++) {
                var value = cell(row, column);
                var td = el('td', numeric[column] ? 'num' : '');
                if (value.length > CSV_CLAMP_CHARS || countLines(value) > CSV_CLAMP_LINES) {
                    td.className = 'long';
                    td.appendChild(el('div', 'csv-cell', value));
                    td.title = 'Click to expand or collapse';
                } else {
                    td.textContent = value;
                }
                tr.appendChild(td);
            }
            return tr;
        }

        function append(from) {
            var to = Math.min(from + RECORD_CHUNK, shown.length);
            var fragment = document.createDocumentFragment();
            for (var i = from; i < to; i++) fragment.appendChild(buildRow(shown[i]));
            tbody.appendChild(fragment);
            var old = wrap.querySelector('.more');
            if (old) old.remove();
            if (to < shown.length) {
                var left = shown.length - to;
                var more = el('button', 'more', 'Show ' + formatCount(Math.min(RECORD_CHUNK, left)) + ' more (' + formatCount(left) + ' left)');
                more._run = function () { append(to); };
                wrap.appendChild(more);
            }
        }

        function buildHead() {
            var tr = el('tr');
            tr.appendChild(el('th', 'csv-no'));
            for (var column = 0; column < width; column++) {
                var th = el('th', isNumericColumn(column) ? 'num' : '');
                var inner = el('div', 'csv-th');
                var button = el('button', 'csv-fbtn');
                inner.appendChild(el('span', 'csv-name', columnName(column)));
                button.setAttribute('aria-label', 'Sort and filter ' + columnName(column));
                button.title = 'Sort and filter';
                button._run = openMenu.bind(null, column, button);
                inner.appendChild(button);
                th.appendChild(inner);
                tr.appendChild(th);
            }
            thead.textContent = '';
            thead.appendChild(tr);
        }

        function refresh() {
            compute();
            var total = all.length - first();
            var active = Object.keys(filters).length;
            var label = shown.length === total ? plural(total, 'row') : formatCount(shown.length) + ' of ' + plural(total, 'row');
            count.textContent = label + ' \u00b7 ' + plural(width, 'column');
            clear.hidden = !active && !sort;
            thead.querySelectorAll('.csv-fbtn').forEach(function (button, column) {
                button.classList.toggle('on', has.call(filters, column));
                button.dataset.sort = sort && sort.column === column ? (sort.descending ? 'desc' : 'asc') : '';
            });
            tbody.textContent = '';
            var none = wrap.querySelector('.rec-none');
            if (none) none.remove();
            var more = wrap.querySelector('.more');
            if (more) more.remove();
            if (shown.length) append(0);
            else wrap.appendChild(el('div', 'rec-none', 'No row matches the current filters.'));
            queueMatches();
        }

        function openMenu(column, button) {
            var reopen = !csvMenu || csvMenu._column !== column;
            closeCsvMenu();
            if (!reopen) return;

            var numbers = isNumericColumn(column);
            var text = query();
            var counts = new Map();
            for (var i = first(); i < all.length; i++) {
                if (!passes(i, column, text)) continue;
                var value = cell(i, column);
                counts.set(value, (counts.get(value) || 0) + 1);
            }
            var values = Array.from(counts.keys()).sort(compareValues(column));
            var listed = values;

            var menu = el('div', 'csv-menu');
            var sortRow = el('div', 'csv-menu-sort');
            var find = el('input', 'rec-filter');
            var allLabel = el('label', 'csv-value all');
            var allBox = el('input');
            var list = el('div', 'csv-values');
            var foot = el('div', 'csv-menu-foot');
            var note = el('span', 'csv-menu-note');
            var only = el('button', 'btn outline', 'Only these');
            var reset = el('button', 'btn outline', 'Clear');
            menu._column = column;

            [[false, numbers ? 'Smallest first' : 'Sort A \u2192 Z'], [true, numbers ? 'Largest first' : 'Sort Z \u2192 A']].forEach(function (entry) {
                var option = el('button', 'btn outline', entry[1]);
                if (sort && sort.column === column && sort.descending === entry[0]) option.classList.add('on');
                option._run = function () {
                    sort = option.classList.contains('on') ? null : { column: column, descending: entry[0] };
                    closeCsvMenu();
                    refresh();
                };
                sortRow.appendChild(option);
            });

            find.type = 'search';
            find.spellcheck = false;
            find.placeholder = numbers ? 'Search, or >10, <=5, 1..9' : 'Search values\u2026';
            allBox.type = 'checkbox';
            allLabel.appendChild(allBox);
            allLabel.appendChild(el('span', 'csv-value-text', 'Select all'));

            function allowed(value) { return !has.call(filters, column) || filters[column].has(value); }

            function store(set) {
                var everything = values.every(function (value) { return set.has(value); });
                if (everything) delete filters[column];
                else filters[column] = set;
                refresh();
                syncAll();
            }

            function current() { return has.call(filters, column) ? new Set(filters[column]) : new Set(values); }

            function syncAll() {
                var checked = listed.filter(allowed).length;
                allBox.checked = listed.length > 0 && checked === listed.length;
                allBox.indeterminate = checked > 0 && checked < listed.length;
                reset.disabled = !has.call(filters, column);
            }

            function fill() {
                var typed = find.value.trim();
                listed = typed ? values.filter(valueMatcher(typed, numbers)) : values;
                var fragment = document.createDocumentFragment();
                listed.slice(0, CSV_VALUE_LIMIT).forEach(function (value) {
                    var label = el('label', 'csv-value');
                    var box = el('input');
                    box.type = 'checkbox';
                    box.checked = allowed(value);
                    box._value = value;
                    label.appendChild(box);
                    label.appendChild(el('span', value === '' ? 'csv-value-text blank' : 'csv-value-text', value === '' ? '(Blanks)' : value));
                    label.appendChild(el('span', 'csv-value-count', formatCount(counts.get(value))));
                    fragment.appendChild(label);
                });
                list.textContent = '';
                list.appendChild(fragment);
                if (!listed.length) list.appendChild(el('div', 'csv-menu-none', 'No value matches.'));
                note.textContent = listed.length > CSV_VALUE_LIMIT
                    ? 'First ' + formatCount(CSV_VALUE_LIMIT) + ' of ' + formatCount(listed.length) + ' values'
                    : plural(listed.length, 'value');
                only.hidden = !typed || !listed.length;
                syncAll();
            }

            list.addEventListener('change', function (event) {
                var set = current();
                if (event.target.checked) set.add(event.target._value);
                else set.delete(event.target._value);
                store(set);
            });
            allBox.addEventListener('change', function () {
                var set = current();
                listed.forEach(function (value) {
                    if (allBox.checked) set.add(value);
                    else set.delete(value);
                });
                store(set);
                fill();
            });
            only._run = function () {
                store(new Set(listed));
                fill();
            };
            reset._run = function () {
                delete filters[column];
                refresh();
                fill();
            };
            find.addEventListener('input', fill);
            find.addEventListener('keydown', function (event) {
                if (event.key !== 'Enter' || only.hidden) return;
                only._run();
                closeCsvMenu();
            });

            foot.appendChild(note);
            foot.appendChild(only);
            foot.appendChild(reset);
            menu.appendChild(sortRow);
            menu.appendChild(find);
            menu.appendChild(allLabel);
            menu.appendChild(list);
            menu.appendChild(foot);
            view.appendChild(menu);
            csvMenu = menu;
            fill();

            var bounds = view.getBoundingClientRect();
            var anchor = button.getBoundingClientRect();
            var top = anchor.bottom - bounds.top + 4;
            menu.style.top = top + 'px';
            menu.style.left = Math.max(4, Math.min(anchor.left - bounds.left, bounds.width - menu.offsetWidth - 4)) + 'px';
            menu.style.maxHeight = Math.max(180, bounds.height - top - 8) + 'px';
            find.focus();
        }

        search.addEventListener('input', function () {
            clearTimeout(filterTimer);
            filterTimer = setTimeout(function () {
                closeCsvMenu();
                refresh();
            }, 200);
        });
        headerBox.addEventListener('change', function () {
            result.header = headerBox.checked;
            filters = {};
            sort = null;
            numeric = [];
            closeCsvMenu();
            buildHead();
            refresh();
            updateChrome();
        });
        clear._run = function () {
            filters = {};
            sort = null;
            closeCsvMenu();
            refresh();
        };
        tbody.addEventListener('click', function (event) {
            var td = event.target.closest('td.long');
            if (td && String(getSelection()) === '') td.classList.toggle('open');
        });
        var lastLeft = 0;
        wrap.addEventListener('scroll', function () {
            if (wrap.scrollLeft !== lastLeft) closeCsvMenu();
            lastLeft = wrap.scrollLeft;
        });

        buildHead();
        refresh();

        state.view = {
            list: tbody,
            query: query,
            text: function () {
                var rows = shown.map(function (row) { return all[row]; });
                if (result.header) rows.unshift(all[0]);
                return CsvTable.stringify(rows, result.delimiter);
            }
        };
    }

    // ---------- Markdown ----------

    var markdown = null;

    function normalizeMath(math) {
        return math.replace(/\\\\([a-zA-Z]+)/g, '\\$1').replace(/\\_/g, '_');
    }

    function mathInline(md, silent) {
        var src = md.src;
        var pos = md.pos;
        if (src.charCodeAt(pos) !== 36) return false;
        var token;
        if (src.charCodeAt(pos + 1) === 36) {
            var close = src.indexOf('$$', pos + 2);
            if (close < 0 || close >= md.posMax || !src.slice(pos + 2, close).trim()) return false;
            if (!silent) {
                token = md.push('math_display', '', 0);
                token.content = src.slice(pos + 2, close);
            }
            md.pos = close + 2;
            return true;
        }
        if (pos > 0 && /[\\$\d]/.test(src.charAt(pos - 1))) return false;
        if (pos + 1 >= md.posMax || /\s/.test(src.charAt(pos + 1))) return false;
        var end = pos + 1;
        while (end < md.posMax && src.charCodeAt(end) !== 36) end += src.charCodeAt(end) === 92 ? 2 : 1;
        if (end >= md.posMax || end === pos + 1) return false;
        if (/\s/.test(src.charAt(end - 1)) || /[\d$]/.test(src.charAt(end + 1))) return false;
        if (!silent) {
            token = md.push('math_inline', '', 0);
            token.content = src.slice(pos + 1, end);
        }
        md.pos = end + 1;
        return true;
    }

    function mathBlock(md, startLine, endLine, silent) {
        var start = md.bMarks[startLine] + md.tShift[startLine];
        if (md.sCount[startLine] - md.blkIndent >= 4 || md.src.slice(start, start + 2) !== '$$') return false;
        var parts = [];
        var line = startLine;
        var text = md.src.slice(start + 2, md.eMarks[startLine]);
        for (;;) {
            var close = text.indexOf('$$');
            if (close >= 0) {
                if (text.slice(close + 2).trim()) return false;
                parts.push(text.slice(0, close));
                break;
            }
            parts.push(text);
            if (++line >= endLine) return false;
            text = md.src.slice(md.bMarks[line] + md.tShift[line], md.eMarks[line]);
        }
        var content = parts.join('\n');
        if (!content.trim()) return false;
        if (silent) return true;
        var token = md.push('math_display', '', 0);
        token.block = true;
        token.content = content;
        token.map = [startLine, line + 1];
        md.line = line + 1;
        return true;
    }

    function getMarkdown() {
        if (markdown) return markdown;
        markdown = window.markdownit({
            html: true,
            linkify: true,
            highlight: function (code, language) {
                if (language && window.hljs && hljs.getLanguage(language)) {
                    try { return hljs.highlight(code, { language: language, ignoreIllegals: true }).value; } catch (e) {}
                }
                return '';
            }
        });
        markdown.inline.ruler.before('escape', 'math_inline', mathInline);
        markdown.block.ruler.before('fence', 'math_block', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
        markdown.renderer.rules.math_inline = function (tokens, index) {
            return '<span class="math" data-math="' + markdown.utils.escapeHtml(tokens[index].content) + '"></span>';
        };
        markdown.renderer.rules.math_display = function (tokens, index) {
            return '<span class="math math-display" data-math="' + markdown.utils.escapeHtml(tokens[index].content) + '"></span>';
        };
        return markdown;
    }

    function slugify(text) {
        return text.toLowerCase().replace(/[^\w\u4e00-\u9fff\s-]/g, '').trim().replace(/\s+/g, '-');
    }

    function renderMath(root) {
        root.querySelectorAll('span.math[data-math]').forEach(function (holder) {
            var source = holder.getAttribute('data-math');
            var display = holder.classList.contains('math-display');
            try {
                katex.render(normalizeMath(source), holder, { displayMode: display, throwOnError: false });
            } catch (e) {
                holder.classList.add('math-error');
                holder.textContent = display ? '$$' + source + '$$' : '$' + source + '$';
            }
        });
    }

    function decorateMarkdown(root, anchors) {
        var used = {};
        var headings = [];
        (anchors ? root.querySelectorAll('h1, h2, h3, h4, h5, h6') : []).forEach(function (heading) {
            var base = slugify(heading.textContent) || 'section';
            var id = base;
            for (var n = 1; used[id]; n++) id = base + '-' + n;
            used[id] = true;
            heading.id = id;
            headings.push(heading);
        });

        root.querySelectorAll('a[href]').forEach(function (link) {
            if (link.getAttribute('href').charAt(0) === '#') return;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
        });

        root.querySelectorAll('table').forEach(function (table) {
            var wrap = el('div', 'table-wrap');
            table.replaceWith(wrap);
            wrap.appendChild(table);
            var firstRow = table.rows[0];
            if (firstRow) table.style.setProperty('--cols', String(firstRow.cells.length));
        });

        root.querySelectorAll('pre').forEach(function (pre) {
            var wrap = el('div', 'code-wrap');
            pre.replaceWith(wrap);
            wrap.appendChild(pre);
            var code = pre.querySelector('code');
            var language = code && /language-([\w+#.-]+)/.exec(code.className);
            // Labels are drawn with CSS so that selecting and copying the page never picks them up.
            if (language) wrap.appendChild(el('span', 'code-lang')).dataset.lang = language[1];
            var copy = el('button', 'code-copy');
            copy.setAttribute('aria-label', 'Copy code');
            copy._run = function () { copyText(pre.textContent, 'Code copied'); };
            wrap.appendChild(copy);
        });

        root.querySelectorAll('li').forEach(function (item) {
            var holder = item.firstElementChild && item.firstElementChild.tagName === 'P' ? item.firstElementChild : item;
            var first = holder.firstChild;
            var match = first && first.nodeType === 3 && /^\[([ xX])\]\s+/.exec(first.nodeValue);
            if (!match) return;
            first.nodeValue = first.nodeValue.slice(match[0].length);
            var box = el('input');
            box.type = 'checkbox';
            box.disabled = true;
            box.checked = match[1] !== ' ';
            holder.insertBefore(box, first);
            item.classList.add('task');
        });

        renderMath(root);
        return headings;
    }

    function renderOutline(headings) {
        ui.outline.textContent = '';
        ui.outline.appendChild(el('div', 'outline-title', 'Outline'));
        var listed = headings.filter(function (heading) { return heading.tagName < 'H5'; });
        if (!listed.length) ui.outline.appendChild(el('div', 'outline-empty', 'No headings'));
        var top = listed.reduce(function (min, heading) { return Math.min(min, Number(heading.tagName.charAt(1))); }, 6);
        listed.forEach(function (heading) {
            var link = el('a', 'l' + (Number(heading.tagName.charAt(1)) - top + 1), heading.textContent);
            link.href = '#' + heading.id;
            link.title = heading.textContent;
            link._heading = heading;
            ui.outline.appendChild(link);
        });
        state.view = { headings: listed };
        updateOutlineHighlight();
    }

    function updateOutlineHighlight() {
        if (ui.outline.hidden || !state.view || !state.view.headings) return;
        var limit = ui.output.getBoundingClientRect().top + 40;
        var current = null;
        state.view.headings.forEach(function (heading) {
            if (heading.getBoundingClientRect().top <= limit) current = heading;
        });
        ui.outline.querySelectorAll('a').forEach(function (link) {
            link.classList.toggle('active', link._heading === current);
        });
    }

    function scrollToAnchor(hash) {
        var id = hash.slice(1);
        try { id = decodeURIComponent(id); } catch (e) {}
        if (!id) { ui.output.scrollTop = 0; return; }
        var quoted = '"' + id.replace(/["\\]/g, '\\$&') + '"';
        var target = ui.output.querySelector('[id=' + quoted + '], a[name=' + quoted + ']');
        if (!target) {
            var slug = slugify(id);
            target = slug && ui.output.querySelector('[id="' + slug + '"]');
        }
        if (target) ui.output.scrollTop += target.getBoundingClientRect().top - ui.output.getBoundingClientRect().top - 10;
    }

    function markdownArticle(text, anchors) {
        var html = getMarkdown().render(text);
        var fragment = DOMPurify.sanitize(html, {
            FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
            RETURN_DOM_FRAGMENT: true
        });
        var article = el('article', anchors ? 'markdown' : 'markdown embedded');
        article.appendChild(fragment);
        return { article: article, headings: decorateMarkdown(article, anchors) };
    }

    function renderMarkdown(text) {
        var rendered = markdownArticle(text, true);
        ui.output.appendChild(rendered.article);
        renderOutline(rendered.headings);
    }

    // ---------- top level rendering ----------

    function renderEmpty() {
        var empty = el('div', 'empty');
        empty.innerHTML =
            '<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/></svg>' +
            '<h2>Drop a file, or paste with <kbd>Ctrl</kbd> + <kbd>V</kbd></h2>' +
            '<p>JSON, JSON Lines, CSV and Markdown are detected automatically. Slightly broken JSON \u2014 stray escapes, single quotes, trailing commas, truncated output \u2014 is repaired where possible.</p>';
        var actions = el('div', 'actions');
        var open = el('button', 'btn outline', 'Open file');
        var paste = el('button', 'btn outline', 'Paste');
        open._run = function () { ui.fileInput.click(); };
        paste._run = pasteFromClipboard;
        actions.appendChild(open);
        actions.appendChild(paste);
        empty.appendChild(actions);
        ui.output.appendChild(empty);
    }

    function describe(result) {
        if (result.format === 'json') {
            if (!isRecordList(result)) return 'JSON';
            return 'JSON Lines \u00b7 ' + formatCount(result.records.length);
        }
        if (result.format === 'csv') {
            return (result.delimiter === '\t' ? 'TSV' : 'CSV') + ' \u00b7 ' + plural(result.rows.length - (result.header ? 1 : 0), 'row');
        }
        return { markdown: 'Markdown', text: 'Plain text', 'json-error': 'Invalid JSON', empty: 'Empty' }[result.format];
    }

    function updateChrome() {
        var result = state.result;
        var text = state.text;
        ui.badge.textContent = describe(result);
        ui.badge.className = 'badge' + (result.format === 'json-error' ? ' error' : result.format === 'empty' || result.format === 'text' ? ' neutral' : '');
        ui.jsonTools.hidden = result.format !== 'json';
        ui.markdownTools.hidden = result.format !== 'markdown';
        ui.outline.hidden = result.format !== 'markdown' || !prefs.outline;
        ui.outlineBtn.classList.toggle('on', prefs.outline);
        ui.unescapeBtn.classList.toggle('on', prefs.unescape);

        var info = [];
        if (state.fileName) info.push(state.fileName);
        if (text) info.push(plural(text.length, 'char'), plural(countLines(text), 'line'));
        ui.docInfo.textContent = info.join(' \u00b7 ');
        ui.docInfo.title = ui.docInfo.textContent;
    }

    function render() {
        var result = state.result;
        ui.output.textContent = '';
        ui.output.scrollTop = 0;
        state.view = null;
        csvMenu = null;
        ui.output.classList.remove('grid');
        if (result.format === 'json') renderJson(result);
        else if (result.format === 'csv') renderCsv(result);
        else if (result.format === 'json-error') renderJsonError(result.error);
        else if (result.format === 'markdown') renderMarkdown(state.text);
        else if (result.format === 'text') ui.output.appendChild(el('pre', 'code', state.text));
        else renderEmpty();
        updateChrome();
        updateOutlineHighlight();
        queueMatches();
    }

    function format() {
        clearTimeout(formatTimer);
        try {
            state.result = detect(state.text, state.override, state.fileName);
            render();
        } catch (e) {
            ui.output.textContent = '';
            var box = el('div', 'error-box');
            box.appendChild(el('h3', '', 'Could not render this input'));
            box.appendChild(el('p', '', String(e && e.message || e)));
            ui.output.appendChild(box);
            if (window.console) console.error(e);
        }
    }

    function loadText(text, fileName) {
        state.text = text;
        state.fileName = fileName || null;
        state.detached = text.length > LARGE_INPUT_CHARS;
        if (state.detached) {
            ui.input.value = '';
            ui.input.placeholder = 'This input is large (' + (text.length / 1048576).toFixed(1) + ' MB of text), so it is not shown in the editor. Typing here replaces it.';
            if (prefs.mode !== 'readonly') {
                setMode('readonly');
                autoReadonly = true;
            }
        } else {
            if (autoReadonly) setMode('compare');
            ui.input.value = text;
            ui.input.placeholder = 'Paste JSON, JSON Lines, CSV or Markdown here\u2026';
        }
        format();
    }

    // ---------- modes, theme, layout ----------

    function setMode(mode) {
        autoReadonly = false;
        prefs.mode = mode === 'readonly' ? 'readonly' : 'compare';
        ui.workspace.classList.toggle('readonly', prefs.mode === 'readonly');
        ui.modeSwitch.querySelectorAll('button').forEach(function (button) {
            var active = button.getAttribute('data-mode') === prefs.mode;
            button.classList.toggle('active', active);
            button.setAttribute('aria-selected', String(active));
        });
    }

    function applyIndent() {
        ui.indentSelect.value = prefs.indent;
        document.documentElement.style.setProperty('--json-indent', INDENT_WIDTH[prefs.indent] || '2ch');
    }

    function applySplit() {
        ui.workspace.style.setProperty('--split', prefs.split + '%');
    }

    function download() {
        if (state.result.format === 'empty') return;
        var result = state.result;
        var extension = result.format === 'csv' ? (result.delimiter === '\t' ? 'tsv' : 'csv') : result.format === 'markdown' ? 'md' : result.format === 'json' ? (isRecordList(result) ? 'jsonl' : 'json') : 'txt';
        var base = state.fileName ? state.fileName.replace(/\.[^.]*$/, '') : 'formatted';
        var url = URL.createObjectURL(new Blob([resultText()], { type: 'text/plain;charset=utf-8' }));
        var link = el('a');
        link.href = url;
        link.download = base + '.' + extension;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    }

    function openPasteModal() {
        ui.pasteArea.value = '';
        ui.pasteModal.classList.add('show');
        ui.pasteArea.focus();
    }

    function closePasteModal() {
        ui.pasteModal.classList.remove('show');
    }

    function confirmPaste() {
        var text = ui.pasteArea.value;
        closePasteModal();
        if (text) loadText(text, null);
    }

    function pasteFromClipboard() {
        if (!navigator.clipboard || !navigator.clipboard.readText) return openPasteModal();
        navigator.clipboard.readText().then(function (text) {
            if (text) loadText(text, null);
            else openPasteModal();
        }, openPasteModal);
    }

    function readFile(file) {
        file.text().then(function (text) { loadText(text, file.name); }, function () { toast('Could not read ' + file.name); });
    }

    // ---------- events ----------

    ui.input.addEventListener('input', function () {
        state.text = ui.input.value;
        state.detached = false;
        clearTimeout(formatTimer);
        formatTimer = setTimeout(format, DEBOUNCE_MS);
    });

    ui.formatSelect.addEventListener('change', function () {
        state.override = ui.formatSelect.value;
        format();
    });

    ui.indentSelect.addEventListener('change', function () {
        var wasCompact = prefs.indent === 'compact';
        prefs.indent = ui.indentSelect.value;
        savePrefs();
        applyIndent();
        if (wasCompact || prefs.indent === 'compact') render();
    });

    $('expandAllBtn').addEventListener('click', expandAll);
    $('collapseAllBtn').addEventListener('click', collapseAll);

    ui.unescapeBtn.addEventListener('click', function () {
        prefs.unescape = !prefs.unescape;
        savePrefs();
        render();
    });

    ui.outlineBtn.addEventListener('click', function () {
        prefs.outline = !prefs.outline;
        savePrefs();
        updateChrome();
        updateOutlineHighlight();
    });

    $('openBtn').addEventListener('click', function () { ui.fileInput.click(); });
    ui.fileInput.addEventListener('change', function () {
        if (ui.fileInput.files[0]) readFile(ui.fileInput.files[0]);
        ui.fileInput.value = '';
    });
    $('pasteBtn').addEventListener('click', pasteFromClipboard);
    $('clearBtn').addEventListener('click', function () {
        loadText('', null);
        ui.input.focus();
    });
    $('copyInputBtn').addEventListener('click', function () {
        if (state.text) copyText(state.text, 'Input copied');
    });
    $('copyBtn').addEventListener('click', function () {
        if (state.result.format !== 'empty') copyText(resultText(), 'Result copied');
    });
    $('downloadBtn').addEventListener('click', download);

    $('themeBtn').addEventListener('click', function () {
        prefs.theme = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', prefs.theme);
        savePrefs();
    });

    ui.modeSwitch.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-mode]');
        if (button) setMode(button.getAttribute('data-mode'));
    });

    ui.output.addEventListener('click', function (event) {
        var target = event.target;
        var runner = target.closest('button');
        if (runner && runner._run) {
            event.stopPropagation();
            runner._run();
            queueMatches();
            return;
        }
        var link = target.closest('a[href]');
        if (link) {
            if (link.getAttribute('href').charAt(0) === '#') {
                event.preventDefault();
                scrollToAnchor(link.getAttribute('href'));
            }
            return;
        }
        var head = target.closest('.rec-head');
        if (head) {
            var row = head.parentNode;
            if (row.classList.contains('open')) row.classList.remove('open');
            else openRecord(row);
            queueMatches();
            return;
        }
        if (target.closest('.jt.tog, .jk, .jell')) {
            var node = target.closest('.jn');
            if (!node || !node._size) return;
            if (node.classList.contains('open')) node.classList.remove('open');
            else openNode(node, 1);
            queueMatches();
        }
    });

    ui.output.addEventListener('mouseover', function (event) {
        var row = event.target.closest('.jr');
        if (row && !row.classList.contains('jend') && row !== rowTools.parentNode) row.appendChild(rowTools);
    });
    ui.output.addEventListener('mouseleave', function () { rowTools.remove(); });

    ui.outline.addEventListener('click', function (event) {
        var link = event.target.closest('a');
        if (!link) return;
        event.preventDefault();
        scrollToAnchor(link.getAttribute('href'));
    });

    var scrollQueued = false;
    ui.output.addEventListener('scroll', function () {
        if (scrollQueued) return;
        scrollQueued = true;
        requestAnimationFrame(function () {
            scrollQueued = false;
            ui.toTop.classList.toggle('show', ui.output.scrollTop > 400);
            updateOutlineHighlight();
        });
    });

    ui.toTop.addEventListener('click', function () { ui.output.scrollTop = 0; });

    ui.splitter.addEventListener('pointerdown', function (event) {
        ui.splitter.setPointerCapture(event.pointerId);
        ui.splitter.classList.add('dragging');
        event.preventDefault();
    });
    ui.splitter.addEventListener('pointermove', function (event) {
        if (!ui.splitter.classList.contains('dragging')) return;
        var bounds = ui.workspace.getBoundingClientRect();
        var pad = parseFloat(getComputedStyle(ui.workspace).paddingLeft) || 0;
        prefs.split = Math.round(Math.min(85, Math.max(15, (event.clientX - bounds.left - pad) / (bounds.width - 2 * pad) * 100)) * 10) / 10;
        applySplit();
    });
    function endDrag() {
        if (!ui.splitter.classList.contains('dragging')) return;
        ui.splitter.classList.remove('dragging');
        savePrefs();
    }
    ui.splitter.addEventListener('pointerup', endDrag);
    ui.splitter.addEventListener('pointercancel', endDrag);
    ui.splitter.addEventListener('dblclick', function () {
        prefs.split = DEFAULT_SPLIT;
        applySplit();
        savePrefs();
    });

    $('pasteCancelBtn').addEventListener('click', closePasteModal);
    $('pasteConfirmBtn').addEventListener('click', confirmPaste);
    ui.pasteModal.addEventListener('mousedown', function (event) {
        if (event.target === ui.pasteModal) closePasteModal();
    });

    document.addEventListener('keydown', function (event) {
        var modalOpen = ui.pasteModal.classList.contains('show');
        if (event.key === 'Escape' && modalOpen) {
            closePasteModal();
        } else if (event.key === 'Escape' && csvMenu) {
            closeCsvMenu();
        } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            if (modalOpen) confirmPaste();
            else format();
        }
    });

    document.addEventListener('mousedown', function (event) {
        if (csvMenu && !csvMenu.contains(event.target) && !event.target.closest('.csv-fbtn')) closeCsvMenu();
    });

    document.addEventListener('paste', function (event) {
        var tag = event.target && event.target.tagName;
        if (tag === 'TEXTAREA' || tag === 'INPUT') return;
        var text = event.clipboardData && event.clipboardData.getData('text');
        if (!text) return;
        event.preventDefault();
        loadText(text, null);
    });

    var dragDepth = 0;
    function hasFiles(event) {
        return event.dataTransfer && Array.prototype.indexOf.call(event.dataTransfer.types, 'Files') >= 0;
    }
    window.addEventListener('dragenter', function (event) {
        if (!hasFiles(event)) return;
        dragDepth++;
        ui.dropOverlay.classList.add('show');
    });
    window.addEventListener('dragleave', function (event) {
        if (!hasFiles(event)) return;
        if (--dragDepth <= 0) {
            dragDepth = 0;
            ui.dropOverlay.classList.remove('show');
        }
    });
    window.addEventListener('dragover', function (event) {
        if (hasFiles(event)) event.preventDefault();
    });
    window.addEventListener('drop', function (event) {
        if (!hasFiles(event)) return;
        event.preventDefault();
        dragDepth = 0;
        ui.dropOverlay.classList.remove('show');
        if (event.dataTransfer.files[0]) readFile(event.dataTransfer.files[0]);
    });

    if (window.matchMedia) {
        matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function (event) {
            if (prefs.theme === 'auto') document.documentElement.setAttribute('data-theme', event.matches ? 'dark' : 'light');
        });
    }

    // ---------- start ----------

    applyIndent();
    applySplit();
    setMode(prefs.mode);
    format();

    window.SmartFormatter = { load: loadText };
})();
