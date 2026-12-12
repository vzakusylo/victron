'use strict';

const { parse } = require('./vendor/acorn/dist/acorn');

const prefix = 'async function __perfGenerated(msg) {\n';
const parseBody = source => parse(source, { ecmaVersion: 'latest', preserveParens: true }).body[0].body;
const isFunction = node => ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type);
const isAsyncLoop = node => node.type === 'ForOfStatement' && node.await;
const isAwait = node => node.type === 'AwaitExpression' || isAsyncLoop(node);

function children(node) {
    return Object.values(node).flatMap(value => Array.isArray(value) ? value : [value])
        .filter(value => typeof value?.type === 'string').sort((a, b) => a.start - b.start || b.end - a.end);
}

function awaitsInScope(node) {
    return isAwait(node) || (!isFunction(node) && children(node).some(awaitsInScope));
}

function hasTopLevelAwait(code) {
    return awaitsInScope(parseBody(prefix + code + '\n}'));
}

function instrumentAsync(code) {
    const source = prefix + code + '\n}';
    const body = parseBody(source);
    if (!awaitsInScope(body)) return null;

    function replaceChildren(node, frame, replace) {
        let out = '', cursor = node.start;
        for (const child of children(node)) {
            if (child.start < cursor) continue; // Shorthand properties have overlapping key/value spans.
            out += source.slice(cursor, child.start) + (replace?.(child) ?? render(child, frame));
            cursor = child.end;
        }
        return out + source.slice(cursor, node.end);
    }

    const asBlock = (node, text) => node.type === 'BlockStatement' ? text : `{\n${text}\n}`;
    function loop(node, frame, labels = '') {
        const code = replaceChildren(node, frame, child => {
            if (child === node.left) return source.slice(child.start, child.end);
            if (child === node.right) return `__perfPauseValue(${frame}, (${render(child, frame)}))`;
            if (child === node.body) {
                return `{ ${frame}?.resume(); try ${asBlock(child, render(child, frame))} finally { ${frame}?.pause(); } }`;
            }
        });
        // The iterator protocol can await next/return outside the loop body.
        return `try { ${labels}${code} } finally { ${frame}?.resume(); }`;
    }

    function render(node, frame) {
        if (isFunction(node)) {
            if (node.generator) return source.slice(node.start, node.end);
            if (!node.async || !awaitsInScope(node.body)) return replaceChildren(node, frame);
            const inner = '__perfFrame';
            const block = render(node.body, inner);
            const contents = node.body.type === 'BlockStatement' ? block.slice(1, -1) : `return (${block});`;
            return source.slice(node.start, node.body.start) +
                `{ const ${inner} = __perfTrace.fork(); try {\n${contents}\n} finally { ${inner}?.pause(); } }` +
                source.slice(node.body.end, node.end);
        }
        if (node.type === 'AwaitExpression') {
            const operand = replaceChildren(node, frame).slice('await'.length);
            return `__perfResumeValue(${frame}, await __perfPauseValue(${frame}, (${operand})))`;
        }
        if (isAsyncLoop(node)) return loop(node, frame);
        if (node.type === 'LabeledStatement') {
            let inner = node.body;
            while (inner.type === 'LabeledStatement') inner = inner.body;
            if (isAsyncLoop(inner)) return loop(inner, frame, source.slice(node.start, inner.start));
        }
        if (node.type === 'CatchClause' || node.type === 'TryStatement') {
            const resume = node.type === 'CatchClause' ? node.body : node.finalizer;
            return replaceChildren(node, frame, child => child === resume
                ? `{ ${frame}?.resume(); ${render(child, frame).slice(1)}` : undefined);
        }
        return replaceChildren(node, frame);
    }

    return render(body, '__perfTrace').slice(1, -1);
}

module.exports = { hasTopLevelAwait, instrumentAsync };
