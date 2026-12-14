// #include lib/feature-flags.js
// #include lib/feature-flag-storage.js
return restoreFeatureFlags(Date.now()).catch(error => node.error(error.message));
