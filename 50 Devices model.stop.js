if (env.get('VICTRON_LOCAL_TUYA_POLL') !== 'false' && typeof deviceModule !== 'undefined') {
    const requireTool = deviceModule.createRequire('/data/home/nodered/tools/tuya-local-poll.js');
    try {
        const file = requireTool.resolve('./tuya-local-poll.js');
        requireTool.cache[file]?.exports.stopWorker();
    } catch (error) {
        node.warn('Could not stop local Tuya poll: ' + (error.code || error.name));
    }
}
