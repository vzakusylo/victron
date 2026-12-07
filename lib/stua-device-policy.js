//! Shared disable policy for the Stua model and the generated Tuya node.
function stuaDeviceDisabled() { return true; }

if (typeof module !== 'undefined' && module.exports) module.exports = { stuaDeviceDisabled };
