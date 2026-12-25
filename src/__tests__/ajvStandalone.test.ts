import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { compactErrorLiterals, pruneEmbeddedSchemas } from '../../scripts/ajvStandalone';

describe('compactErrorLiterals', () => {
    it('builds the same error objects, in the same key order', () => {
        const code = 'const instancePath="/a";const out = [{instancePath,schemaPath:"#/type",keyword:"type",params:{type: "a,b}"}},'
            + '{instancePath:instancePath+"/b",schemaPath:"#/enum",keyword:"enum",params:{allowedValues: [1,2]}}];';
        const run = (js: string) => runInNewContext(`${js}\nJSON.stringify(out);`) as string;
        const compact = compactErrorLiterals(code, { messages: false });
        expect(compact.match(/e\$\(/g)).toHaveLength(2);
        expect(run(code)).toContain('/a/b');
        expect(run(compact)).toBe(run(code));
    });

    it('throws on a literal without the fields it expects', () => {
        const code = 'const out = {instancePath,schemaPath:"#/type",keyword:"type",params:{}};';
        expect(() => compactErrorLiterals(code, { messages: true })).toThrow('lacks ,message:');
        expect(() => compactErrorLiterals('const a = 1;', { messages: false })).toThrow('no ajv error literals');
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

    it('throws on a use that it does not know', () => {
        expect(() => pruneEmbeddedSchemas(schema('schema1'))).toThrow('unexpected use');
        expect(() => pruneEmbeddedSchemas(schema('schema1.properties.a.minLength'))).toThrow('unexpected use');
        expect(() => pruneEmbeddedSchemas(schema('schema1.properties["a"].enum'))).toThrow('unexpected use');
    });
});
