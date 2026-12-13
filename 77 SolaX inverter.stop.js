const runtime = context.get('solaxRuntime');
const finish = () => {
    if (runtime && context.get('solaxRuntime') === runtime) context.set('solaxRuntime', undefined);
    flow.set('solaxStatus', undefined);
};
if (runtime) {
    runtime.stopped = true;
    runtime.client?.close();
    const pending = ['solaxControlStorageTail', 'solaxRestartStorageTail']
        .map(key => context.get(key)).filter(Boolean);
    if (pending.length) {
        Promise.all(pending).then(() => {
            finish();
            done?.();
        }, error => {
            node.warn(`SolaX storage shutdown: ${error.message}`);
            finish();
            done?.(error);
        });
        return;
    }
}
finish();
done?.();
