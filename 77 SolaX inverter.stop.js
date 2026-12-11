const runtime = context.get('solaxRuntime');
if (runtime) {
    runtime.stopped = true;
    runtime.client?.close();
    context.set('solaxRuntime', undefined);
}
flow.set('solaxStatus', undefined);
