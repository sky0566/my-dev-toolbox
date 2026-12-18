'use strict';
const assert = require('assert');
const { parse, stringify } = require('../docs/html/lenient-json.js');

let passed = 0;
function test(name, fn) {
    try { fn(); passed++; }
    catch (e) { console.error('FAIL ' + name + '\n  ' + e.message); process.exitCode = 1; }
}
const values = (r) => r.records.map((x) => ('value' in x ? x.value : { __error: x.error }));
const one = (text) => { const r = parse(text); assert.ok(r.records, 'not recognised: ' + JSON.stringify(r.error)); assert.strictEqual(r.records.length, 1); return r.records[0].value; };
const kinds = (text) => Object.keys(parse(text).repairs);

test('strict json untouched', () => {
    const r = parse('{"a":[1,2,{"b":null}],"c":"x\\ny"}');
    assert.deepStrictEqual(values(r), [{ a: [1, 2, { b: null }], c: 'x\ny' }]);
    assert.deepStrictEqual(r.repairs, {});
});
test('strict scalars', () => {
    assert.strictEqual(one('42'), 42);
    assert.strictEqual(one('"hello"'), 'hello');
    assert.strictEqual(one('null'), null);
});
test('BOM', () => assert.deepStrictEqual(one('\uFEFF{"a":1}'), { a: 1 }));
test('jsonl', () => {
    const r = parse('{"a":1}\n{"a":2}\n\n[3]\n');
    assert.deepStrictEqual(values(r), [{ a: 1 }, { a: 2 }, [3]]);
    assert.deepStrictEqual(r.records.map((x) => x.line), [1, 2, 4]);
    assert.deepStrictEqual(r.repairs, {});
});
test('jsonl crlf', () => assert.deepStrictEqual(values(parse('{"a":1}\r\n{"a":2}\r\n')), [{ a: 1 }, { a: 2 }]));
test('raw control chars in string', () => {
    assert.deepStrictEqual(one('{"a":"line1\nline2\ttab"}'), { a: 'line1\nline2\ttab' });
    assert.ok(kinds('{"a":"x\ty"}').includes('raw control character in string'));
});
test('invalid escapes kept', () => {
    assert.deepStrictEqual(one('{"re":"\\d+\\(x\\)","p":"C:\\Users\\me"}'), { re: '\\d+\\(x\\)', p: 'C:\\Users\\me' });
    assert.deepStrictEqual(one('{"a":"\\u12G4"}'), { a: '\\u12G4' });
});
test('non-standard escapes', () => {
    assert.deepStrictEqual(one('{"a":"\\x41\\u{1F600}\\\'"}'), { a: 'A\u{1F600}\'' });
});
test('single quotes', () => assert.deepStrictEqual(one("{'a': 'it\\'s', 'b': [1]}"), { a: "it's", b: [1] }));
test('python repr', () => assert.deepStrictEqual(one("{'a': True, 'b': None, 'c': False}"), { a: true, b: null, c: false }));
test('typographic quotes', () => assert.deepStrictEqual(one('{\u201Ca\u201D: \u201Cb\u201D}'), { a: 'b' }));
test('unescaped inner quotes', () => {
    assert.deepStrictEqual(one('{"a": "he said "hi" to me", "b": 1}'), { a: 'he said "hi" to me', b: 1 });
});
test('apostrophe inside double quoted string is not a repair', () => {
    assert.deepStrictEqual(parse('{"a": "it\'s"}').repairs, {});
});
test('trailing and extra commas', () => {
    assert.deepStrictEqual(one('{"a":[1,2,],"b":2,}'), { a: [1, 2], b: 2 });
    assert.deepStrictEqual(one('[1,,2]'), [1, 2]);
});
test('missing comma across lines', () => {
    assert.deepStrictEqual(one('{\n "a": "x"\n "b": 2\n}'), { a: 'x', b: 2 });
});
test('comments', () => {
    assert.deepStrictEqual(one('{\n // c\n "a": 1, /* d */ "b": "http://x//y"\n}'), { a: 1, b: 'http://x//y' });
});
test('unquoted keys', () => assert.deepStrictEqual(one('{a: 1, b-c: "x", $d: 2}'), { a: 1, 'b-c': 'x', $d: 2 }));
test('numbers', () => {
    assert.deepStrictEqual(one('[+1, .5, 5., 0x1F, -0x10, NaN, -Infinity, 1e3]'), [1, 0.5, 5, 31, -16, null, null, 1000]);
});
test('truncated', () => {
    assert.deepStrictEqual(one('{"a": [1, 2, {"b": "unfin'), { a: [1, 2, { b: 'unfin' }] });
    assert.deepStrictEqual(one('{"a": 1, "b":'), { a: 1, b: null });
});
test('nbsp whitespace', () => assert.deepStrictEqual(one('{\u00A0"a":\u00A01\u200B}'), { a: 1 }));
test('double-encoded', () => {
    const r = parse(JSON.stringify(JSON.stringify({ a: 1, s: 'q"q' })));
    assert.deepStrictEqual(values(r), [{ a: 1, s: 'q"q' }]);
    assert.ok(r.repairs['JSON was wrapped in a string']);
});
test('escaped without outer quotes', () => {
    assert.deepStrictEqual(one('{\\"a\\":1,\\"b\\":\\"x\\\\ny\\"}'), { a: 1, b: 'x\ny' });
});
test('escaped jsonl', () => {
    assert.deepStrictEqual(values(parse('{\\"a\\":1}\n{\\"a\\":2}')), [{ a: 1 }, { a: 2 }]);
});
test('string that is not json stays a string', () => assert.strictEqual(one('"{not json"'), '{not json'));
test('fenced', () => {
    const r = parse('```json\n{"a":1}\n```');
    assert.deepStrictEqual(values(r), [{ a: 1 }]);
    assert.strictEqual(r.records[0].line, 2);
});
test('pretty-printed concatenated records', () => {
    const r = parse('{\n  "a": 1\n}\n{\n  "a": 2\n}\n');
    assert.deepStrictEqual(values(r), [{ a: 1 }, { a: 2 }]);
    assert.deepStrictEqual(r.records.map((x) => x.line), [1, 4]);
});
test('concatenated on one line', () => assert.deepStrictEqual(values(parse('{"a":1}{"a":2} [3]')), [{ a: 1 }, { a: 2 }, [3]]));
test('records separated by commas', () => assert.deepStrictEqual(values(parse('{"a":1},\n{"a":2},\n')), [{ a: 1 }, { a: 2 }]));
test('jsonl lenient line', () => {
    const r = parse('{"a":1}\n{"a":"C:\\dir",}\n{"a":3}');
    assert.deepStrictEqual(values(r), [{ a: 1 }, { a: 'C:\\dir' }, { a: 3 }]);
});
test('jsonl bad line is reported and others survive', () => {
    const r = parse('{"a":1}\n{"a": oops}\n{"a":3}');
    assert.strictEqual(r.records.length, 3);
    assert.ok(r.records[1].error);
    assert.strictEqual(r.records[1].raw, '{"a": oops}');
    assert.strictEqual(r.records[1].line, 2);
    assert.deepStrictEqual(r.records[2].value, { a: 3 });
    assert.deepStrictEqual(r.repairs, {});
});
test('jsonl truncated middle line is an error, last line is completed', () => {
    const r = parse('{"a":1}\n{"a":[1,\n{"a":3}\n{"a":"cut');
    assert.ok(r.records[1].error);
    assert.deepStrictEqual(r.records[3].value, { a: 'cut' });
});
test('multi-line stream recovers after bad record', () => {
    const r = parse('{\n "a": 1\n}\n{\n "a": @\n}\n{\n "a": 3\n}');
    assert.strictEqual(r.records.length, 3);
    assert.ok(r.records[1].error);
    assert.deepStrictEqual(r.records[2].value, { a: 3 });
});
test('__proto__ key is plain data', () => {
    const v = one('{"__proto__": {"x": 1}, a: 1}');
    assert.strictEqual(Object.getPrototypeOf(v), Object.prototype);
    assert.deepStrictEqual(Object.keys(v), ['__proto__', 'a']);
});
test('deep nesting does not crash', () => {
    const r = parse('['.repeat(5000) + '1,' );
    assert.ok(r.records === null || r.records.length >= 0);
});

// Things that must NOT be taken for JSON
for (const [name, text] of [
    ['markdown link', '[link](https://x.y) and text'],
    ['footnote style', '[1] Some reference\n[2] Another'],
    ['checkbox list', '[ ] todo\n[x] done'],
    ['plain text', 'hello world'],
    ['heading', '# Title\n\n{"a":1}'],
    ['template', '{{ name }} is here'],
    ['prose in braces', '{this is not json}'],
    ['readme with fenced json', '# Doc\n\n```json\n{"a":1}\n```\n\nmore'],
    ['fenced then prose', '```json\n{"a":1}\n```\ntrailing prose'],
    ['empty', ''],
]) {
    test('not json: ' + name, () => assert.strictEqual(parse(text).records, null));
}
test('valid record followed by prose keeps the record and flags the rest', () => {
    const r = parse('{"a":1}\nSome explanation here');
    assert.deepStrictEqual(r.records[0].value, { a: 1 });
    assert.strictEqual(r.records[1].raw, 'Some explanation here');
});
test('error has position', () => {
    const r = parse('{\n  "a": @\n}');
    assert.strictEqual(r.records, null);
    assert.strictEqual(r.error.line, 2);
    assert.strictEqual(r.error.column, 8);
});
test('big integers survive a round trip', () => {
    const v = one('{"id":12345678901234567890,"n":42,"f":1.5}');
    assert.strictEqual(v.id, 12345678901234567890n);
    assert.strictEqual(v.n, 42);
    assert.strictEqual(v.f, 1.5);
    assert.strictEqual(stringify(v), '{"id":12345678901234567890,"n":42,"f":1.5}');
});
test('big integers in jsonl and lenient input', () => {
    const r = parse('{"id":9007199254740993}\n{"id":-9007199254740993}');
    assert.deepStrictEqual(values(r), [{ id: 9007199254740993n }, { id: -9007199254740993n }]);
    assert.strictEqual(one("{'id': 12345678901234567890,}").id, 12345678901234567890n);
});
test('digit runs inside strings are not numbers', () => {
    const v = one('{"s":"12345678901234567890","n":9007199254740991}');
    assert.strictEqual(v.s, '12345678901234567890');
    assert.strictEqual(v.n, 9007199254740991);
    assert.strictEqual(stringify(v, 2), JSON.stringify(v, null, 2));
});
test('performance: 20MB-ish jsonl strict path', () => {
    const line = JSON.stringify({ id: 1, text: 'x'.repeat(200), nested: { a: [1, 2, 3] } });
    const text = Array(50000).fill(line).join('\n');
    const t = Date.now();
    const r = parse(text);
    assert.strictEqual(r.records.length, 50000);
    assert.ok(Date.now() - t < 3000, 'too slow: ' + (Date.now() - t));
});
test('performance: lenient single document', () => {
    const text = '[' + Array(30000).fill("{'id': 1, 'text': 'abc def', 'ok': True,}").join(',\n') + ']';
    const t = Date.now();
    const r = parse(text);
    assert.strictEqual(r.records[0].value.length, 30000);
    assert.ok(Date.now() - t < 3000, 'too slow: ' + (Date.now() - t));
});

console.log(passed + ' passed' + (process.exitCode ? ', with failures' : ''));
