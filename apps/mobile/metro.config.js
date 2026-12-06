const { getDefaultConfig } = require('expo/metro-config')

// Standalone app: Expo's default resolver already handles `src/loom/*.mjs`
// (ESM transport) next to the TSX screens, so no custom resolver is installed.
module.exports = getDefaultConfig(__dirname)
