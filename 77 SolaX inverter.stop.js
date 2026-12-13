const runtime = context.get('solaxRuntime');
const finish = () => {
    if (runtime && context.get('solaxRuntime') === runtime) {
        context.set('solaxRuntime', undefined);
        flow.set('solaxStatus', undefined);
    }
};
if (runtime) {
    runtime.stopped = true;
    runtime.client?.close();
    const pending = [runtime.pollWork, runtime.restartCommandWork, runtime.controlModeWrite, runtime.historyWrite].filter(Boolean);
    if (pending.length || context.get('solaxControlStorageTail') || context.get('solaxRestartStorageTail')) {
        const work = (async () => {
            let failure;
            for (const work of pending) {
                try { await work; }
                catch (error) { failure ??= error; }
            }
            while (true) {
                const keys = ['solaxControlStorageTail', 'solaxRestartStorageTail'];
                const snapshot = Object.fromEntries(keys.map(key => [key, context.get(key)]));
                const tails = Object.values(snapshot).filter(Boolean);
                if (!tails.length) break;
                const results = await Promise.allSettled(tails);
                const rejected = results.find(result => result.status === 'rejected');
                if (rejected) failure ??= rejected.reason;
                if (keys.every(key => context.get(key) === snapshot[key])) break;
            }
            if (failure) node.warn?.(`SolaX shutdown: ${failure.message}`);
            finish();
        })();
        runtime.stopWork = work;
        work.catch(error => {
            node.warn?.(`SolaX storage shutdown: ${error.message}`);
            finish();
        });
        return work;
    }
}
finish();
