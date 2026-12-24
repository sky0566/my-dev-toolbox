'use strict';
const assert = require('assert');
const { parse, analyse, stringify } = require('../docs/html/csv-table.js');
const lenient = require('../docs/html/lenient-json.js');

let passed = 0;
function test(name, fn) {
    try { fn(); passed++; }
    catch (e) { console.error('FAIL ' + name + '\n  ' + e.message); process.exitCode = 1; }
}

test('plain rows', () => {
    assert.deepStrictEqual(parse('a,b,c\n1,2,3\n', ','), [['a', 'b', 'c'], ['1', '2', '3']]);
    assert.deepStrictEqual(parse('a,b\r\n1,2', ','), [['a', 'b'], ['1', '2']]);
});
test('empty fields and blank lines', () => {
    assert.deepStrictEqual(parse('a,,c\n\n,,\nx,y,', ','), [['a', '', 'c'], ['', '', ''], ['x', 'y', '']]);
    assert.deepStrictEqual(parse('', ','), []);
    assert.deepStrictEqual(parse('\n\n', ','), []);
});
test('quoted fields', () => {
    assert.deepStrictEqual(parse('"a,b","say ""hi""","line1\nline2"\n"",x', ','), [['a,b', 'say "hi"', 'line1\nline2'], ['', 'x']]);
});
test('unterminated quote keeps the rest', () => {
    assert.deepStrictEqual(parse('a,"b\nc', ','), [['a', 'b\nc']]);
});
test('text after a closing quote is kept', () => {
    assert.deepStrictEqual(parse('"a"b,c', ','), [['ab', 'c']]);
});
test('BOM is dropped', () => {
    assert.deepStrictEqual(parse('\uFEFFa,b\n1,2', ','), [['a', 'b'], ['1', '2']]);
});
test('row limit', () => {
    assert.strictEqual(parse('a\nb\nc\nd', ',', 2).length, 2);
});
test('sniffs comma, tab and semicolon', () => {
    assert.strictEqual(analyse('id,name,score\n1,Ann,3.5\n2,Bob,4\n').delimiter, ',');
    assert.strictEqual(analyse('id\tname\n1\tAnn, Bob\n').delimiter, '\t');
    assert.strictEqual(analyse('id;name;price\n1;Ann;3,5\n2;Bob;4,0\n').delimiter, ';');
});
test('header guess', () => {
    assert.strictEqual(analyse('id,name,score\n1,Ann,3.5\n2,Bob,4\n').header, true);
    assert.strictEqual(analyse('1,2,3\n4,5,6\n7,8,9\n').header, false);
    assert.strictEqual(analyse('a,a,b\n4,5,6\n7,8,9\n').header, false);
});
test('a short last row is tolerated', () => {
    const r = analyse('a,b,c\n1,2,3\n4,5');
    assert.strictEqual(r.columns, 3);
    assert.strictEqual(r.rows.length, 3);
});
test('prose, code and markdown are not tables', () => {
    assert.strictEqual(analyse('Hello, world\nGoodbye, world'), null);
    assert.strictEqual(analyse('First, we do this.\nThen, we do that.\nFinally, we stop.'), null);
    assert.strictEqual(analyse('foo(a, b);\nbar(c, d);\nbaz(e, f);'), null);
    assert.strictEqual(analyse('int a = 1;\nint b = 2;\nint c = 3;'), null);
    assert.strictEqual(analyse('- one, two\n- three, four\n- five, six'), null);
    assert.strictEqual(analyse('| a | b |\n|---|---|\n| 1 | 2 |'), null);
    assert.strictEqual(analyse('just one line, with a comma'), null);
    assert.strictEqual(analyse('a,b,c\n1,2\n3,4,5,6\n7'), null);
});
test('force picks a delimiter anyway', () => {
    assert.strictEqual(analyse('a|b|c\n1|2|3', { force: true }).delimiter, '|');
    assert.strictEqual(analyse('a,b,c\n1,2\n3,4,5,6', { force: true }).columns, 4);
    assert.deepStrictEqual(analyse('single\ncolumn', { force: true }).rows, [['single'], ['column']]);
    assert.strictEqual(analyse('a,b\tc\n1,2\t3', { delimiter: '\t' }).columns, 2);
});
test('stringify round trip', () => {
    const rows = [['a,b', 'say "hi"', 'line1\nline2', ' pad', ''], ['1', '2', '3', '4', '5']];
    assert.deepStrictEqual(parse(stringify(rows, ','), ','), rows);
    assert.deepStrictEqual(parse(stringify(rows, '\t'), '\t'), rows);
    assert.strictEqual(stringify([['a', 'b|c']], '|'), 'a|"b|c"\n');
});
test('typical tables are not mistaken for JSON', () => {
    ['id,name\n1,Ann\n2,Bob', '"id","name"\n"1","Ann"', '1,2,3\n4,5,6\n7,8,9', 'a\tb\n1\t2'].forEach((text) => {
        const r = lenient.parse(text);
        assert.ok(!r.records, 'read as JSON: ' + JSON.stringify(text) + ' -> ' + JSON.stringify(r.records));
    });
});
test('performance: 100k rows', () => {
    const text = 'id,name,note\n' + Array.from({ length: 100000 }, (_, i) => i + ',name' + i + ',"note, ' + i + '"').join('\n');
    const t = Date.now();
    const r = analyse(text);
    assert.strictEqual(r.rows.length, 100001);
    assert.ok(Date.now() - t < 2000, 'too slow: ' + (Date.now() - t));
});

console.log(passed + ' passed' + (process.exitCode ? ', with failures' : ''));
