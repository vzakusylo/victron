'use strict';

// Lint for accidental feature flag misuse, not a security boundary.
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { parse } = require('./perf/vendor/acorn/dist/acorn');

const root = path.join(__dirname, '..');

function readRegistry() {
    const source = readFileSync(path.join(root, 'lib', 'feature-flags.js'), 'utf8');
    return new Function(source + '\nreturn featureRegistry();')();
}

function literalString(node) {
    if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
    if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
    return null;
}

function unknownFlagCalls(source, registry, filename) {
    const ast = parse(source, {
        ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true, locations: true
    });
    const failures = [];
    const registrySource = filename === 'lib/feature-flags.js';
    function visit(node, parent, key, grandparent) {
        const identifier = node.type === 'Identifier' && node.name === 'featureEnabled';
        const namedLiteral = !registrySource && literalString(node) === 'featureEnabled';
        const declaration = registrySource && grandparent?.type === 'Program' &&
            parent?.type === 'FunctionDeclaration' && key === 'id';
        const direct = identifier && parent?.type === 'CallExpression' && key === 'callee';
        if (direct) {
            const id = literalString(parent.arguments[0]);
            if (id === null) {
                failures.push(`${node.loc.start.line}: featureEnabled requires a string literal as its first argument`);
            } else if (!Object.hasOwn(registry, id)) {
                failures.push(`${node.loc.start.line}: unregistered feature flag ${JSON.stringify(id)}`);
            }
        } else if (namedLiteral || (identifier && !declaration)) {
            failures.push(`${node.loc.start.line}: featureEnabled may only be used as a direct call`);
        }
        for (const [childKey, value] of Object.entries(node)) {
            if (Array.isArray(value)) {
                for (const child of value) if (child?.type) visit(child, node, childKey, parent);
            } else if (value?.type) visit(value, node, childKey, parent);
        }
    }
    visit(ast);
    return failures;
}

function main() {
    const registry = readRegistry();
    const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
        cwd: root, encoding: 'utf8'
    }).split('\0').filter(file => /^(?:\d{2} [^/]+|lib\/.+)\.js$/.test(file));
    const failures = [];
    for (const file of new Set(files)) {
        const source = readFileSync(path.join(root, file), 'utf8');
        failures.push(...unknownFlagCalls(source, registry, file).map(error => `${file}:${error}`));
    }
    if (failures.length) throw new Error(failures.join('\n'));
    console.log('OK  featureEnabled is used only in direct calls with registered literal IDs');
}

module.exports = { readRegistry, unknownFlagCalls };

if (require.main === module) {
    try { main(); }
    catch (error) {
        console.error(`FAIL  ${error.message}`);
        process.exitCode = 1;
    }
}
