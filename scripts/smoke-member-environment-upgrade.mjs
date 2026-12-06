// Retired: zero-migration builds never upgrade or roll back personal data.
// Use scripts/acceptance/wave3/evidence L13 for explicit old-store refusal,
// fresh 189/245 initialization, Share business flow and restart persistence.
console.error('authority_legacy_upgrade_unsupported: LOOM does not migrate or roll back personal data. This member environment historical upgrade smoke is retired; reinstall into a new data directory.')
process.exitCode = 2
