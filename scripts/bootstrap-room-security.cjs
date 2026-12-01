'use strict';

/*
 * DISABLED — SECURITY MIGRATION GUARD (v10.11.5)
 *
 * Do not run this script.
 *
 * Earlier versions derived trusted room authority and UID/seat bindings from
 * public room fields such as hostAuthUid and playerAuth. Those fields are
 * writable by authenticated clients and therefore cannot prove identity.
 *
 * v10.11.5 provisions schema-2 roots and seat bindings through the separate
 * gudong-room-auth Cloudflare Worker using a verified Firebase ID Token and
 * a server-side Service Account. Existing schema-1 rooms are intentionally
 * not auto-migrated from mutable public metadata. Create a new room after the
 * Worker has been deployed and ROOM_AUTH_URL has been configured.
 *
 * If a legacy room must be preserved, perform a separately reviewed manual
 * migration using trusted identity evidence outside the public room document.
 */

console.error('[bootstrap-room-security] DISABLED: public room fields are not trusted identity evidence.');
console.error('Use the v10.11.5 gudong-room-auth Worker for new rooms. Do not run the legacy bootstrap.');
process.exitCode = 1;
