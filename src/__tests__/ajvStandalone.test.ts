import { runInNewContext, runInThisContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020';
import standaloneCode from 'ajv/dist/standalone';
import { compactChecks, compactErrorLiterals, pruneEmbeddedSchemas } from '../../scripts/ajvStandalone';

describe('compactErrorLiterals', () => {
    it('builds the same error objects, in the same key order', () => {
        const code = 'const instancePath="/a";const out = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "a,b}"}},'
            + '{instancePath:instancePath+"/b",schemaPath:"#/enum",keyword:"enum",params:{allowedValues: [1,2]}}];';
        const run = (js: string) => runInNewContext(`${js}\nJSON.stringify(out);`) as string;
        const compact = compactErrorLiterals(code, { messages: false });
        // The first two lines are the helpers themselves.
        expect(compact.split('\n').slice(2).join('\n').match(/e\$\(/g)).toHaveLength(2);
        expect(run(code)).toContain('/a/b');
        expect(run(compact)).toBe(run(code));
    });

    it('writes a type error short only when every member follows from the type', () => {
        const literal = (path: string, params: string, message: string) => `{instancePath,schemaPath:"${path}",keyword:"type",params:${params},message:${message}}`;
        const code = `const instancePath="/a";const out = [${[
            literal('#/x/type', '{type: "number"}', '"must be number"'),
            literal('#/x/type', '{type: ["string","null"]}', '"must be string,null"'),
            literal('#/x', '{type: "number"}', '"must be number"'),
            literal('#/x/type', '{type: "number"}', '"must be a number"'),
        ].join(',')}];`;
        const run = (js: string) => runInNewContext(`${js}\nJSON.stringify(out);`) as string;
        const compact = compactErrorLiterals(code, { messages: true });
        expect(compact).toContain('t$(instancePath,"#/x","number")');
        expect(compact.match(/t\$\(/g)).toHaveLength(1);
        expect(run(compact)).toBe(run(code));
    });

    it('throws on a literal without the fields it expects', () => {
        const code = 'const out = {instancePath,schemaPath:"#/type",keyword:"type",params:{}};';
        expect(() => compactErrorLiterals(code, { messages: true })).toThrow('lacks ,message:');
        expect(() => compactErrorLiterals('const a = 1;', { messages: false })).toThrow('no ajv error literals');
    });
});

describe('compactChecks', () => {
    const SCHEMA = {
        type: 'object',
        additionalProperties: false,
        required: ['kind'],
        properties: {
            kind: { enum: ['a', 'b', 'x "quoted"'] },
            n: { type: 'number' },
            flag: { type: 'boolean' },
            name: { type: 'string', minLength: 2, maxLength: 3 },
            level: { type: 'number', minimum: -0.5, maximum: 1 },
            list: { type: 'array', maxItems: 2, items: { type: ['number', 'null'], minimum: 0 } },
        },
        allOf: [
            { if: { properties: { kind: { const: 'a' } }, required: ['kind'] }, then: { properties: { name: { enum: ['aa', 'ab'] } } } },
            { if: { properties: { n: true }, required: ['n'] }, then: { properties: { kind: { enum: ['b'] } } } },
        ],
    };
    const INPUTS: unknown[] = [
        null, [], 'a', {}, { kind: 'a' }, { kind: 'c' }, { kind: 'x "quoted"' }, { kind: 1 }, { kind: 'a', other: 1 }, { kind: 'b', n: 1 },
        { kind: 'a', n: 1 }, { kind: 'b', n: NaN }, { kind: 'b', n: Infinity }, { kind: 'b', n: '1' }, { kind: 'b', flag: 0 }, { kind: 'b', flag: false },
        { kind: 'b', flag: undefined }, { kind: 'a', name: 'ab' }, { kind: 'a', name: 'zz' }, { kind: 'b', name: 'z' }, { kind: 'b', name: 'zzzz' },
        { kind: 'b', level: -0.5 }, { kind: 'b', level: -0.6 }, { kind: 'b', level: 1.01 }, { kind: 'b', list: [1, null] }, { kind: 'b', list: [1, 2, 3] },
        { kind: 'b', list: [-1] }, { kind: 'b', list: ['1'] }, { kind: 'b', list: {} },
    ];

    it.each([[true, false], [true, true], [false, false]])('same verdicts and errors (messages: %s, allErrors: %s)', (messages, allErrors) => {
        const ajv = new Ajv2020({ code: { source: true, esm: true, lines: false, optimize: true }, messages, allErrors, allowUnionTypes: true, unicode: false, logger: false });
        ajv.addSchema(SCHEMA, 'thing');
        const code = compactErrorLiterals(pruneEmbeddedSchemas(standaloneCode(ajv, { check: 'thing' })), { messages });
        const compact = compactChecks(code, { messages });
        expect(compact).toMatch(/enum\.includes\(data/);
        expect(compact).toMatch(/[^ ]n\$\(data/);
        const load = (js: string) => runInThisContext(`(() => {${js.replace('"use strict";', '').replace('export const check', 'const check')};return check;})()`) as { (x: unknown): boolean; errors?: unknown };
        const [before, after] = [load(code), load(compact)];
        const run = (check: typeof before) => INPUTS.map((x) => [check(x), JSON.stringify(check.errors ?? null)]);
        expect(run(after)).toEqual(run(before));
        expect(new Set(run(before).map(([ok]) => ok))).toEqual(new Set([true, false]));
    });
});

describe('pruneEmbeddedSchemas', () => {
    const schema = (use: string) =>
        `const schema1 = {"type":"object","properties":{"a":{"enum":["x;const "],"minLength":1},"b":{"type":"string"}},"$defs":{"c":{}}};`
        + `const schema2 = {"minimum":1};function validate1(data){return [${use}];}`;

    it('keeps the lists that errors quote and the names of the properties, and drops a schema that nothing reads', () => {
        const code = schema('schema1.type, f.call(schema1.properties, key0), schema1.properties.a.enum');
        expect(pruneEmbeddedSchemas(code)).toBe(
            'const schema1 = {"type":"object","properties":{"a":{"enum":["x;const "]},"b":0}};'
            + 'function validate1(data){return [schema1.type, f.call(schema1.properties, key0), schema1.properties.a.enum];}',
        );
    });

    it('follows a use through a list', () => {
        const code = 'const schema1 = {"allOf":[{"if":{}},{"then":{"enum":["a"],"minLength":1}}]};function validate1(){return schema1.allOf[1].then.enum;}';
        const pruned = pruneEmbeddedSchemas(code);
        expect(pruned).toBe('const schema1 = {"allOf":{"1":{"then":{"enum":["a"]}}}};function validate1(){return schema1.allOf[1].then.enum;}');
        expect(runInThisContext(`(() => {${pruned}return validate1();})()`)).toEqual(['a']);
    });

    it('throws on a use that it does not know', () => {
        expect(() => pruneEmbeddedSchemas(schema('schema1'))).toThrow('unexpected use');
        expect(() => pruneEmbeddedSchemas(schema('schema1.properties.a.minLength'))).toThrow('unexpected use');
        expect(() => pruneEmbeddedSchemas(schema('schema1.properties["a"].enum'))).toThrow('unexpected use');
    });
});
