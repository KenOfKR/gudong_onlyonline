# v10.11.4 patchset changelog

## Offline speech
- Replaces the in-browser Web Speech capture provider with browser-local Whisper ASR and Silero VAD.
- Default `whisper-small` (~586 MB); `whisper-base` (~206 MB) selectable for lower memory/storage and faster startup.
- Model runtime is loaded lazily; `transcribePCM()` handles 16 kHz mono VAD segments with Chinese language hint.
- Whisper weights are stored by browser-whisper in OPFS; Service Worker caches the versioned app and runtime resources. First setup requires network; later offline behavior depends on retained browser storage/cache.
- Existing `Voice.prepare()`, game-term correction, speech draft, public caption, and voice-command confirmation pipeline remain in use.
- Fixes one misleading correction that rewrote the common phrase「要不然」into the character name「藥不然」.

## Vote receipt authorization and synchronization
- Adds separate immutable `GudongRoomSecurity` room authority, `seats/{playerId}` and `uids/{uid}` bindings; browsers can read/verify but cannot create or edit these roots.
- Adds coordinator-owned `roundSeals`, `personVoteSeals`, and `gameOverSeals`; Rules gate coordinator receipt reads on these trusted documents rather than editable room hints. Rules also verify the commitment marker for every currently listed human seat before allowing a trusted round/person seal.
- Submission checks and finalization use trusted seal proofs; the public `voteSealRound` and `personVoteSealGameId` remain synchronization/display hints only.
- Commitment/receipt queries include `gameId` and round equality filters required by Firestore Rules.
- Adds exponential retry/recovery after subscription failure; failed sync does not fall back to the legacy shared-room ballot path.
- Host/coordinator decisions use trusted security-root state instead of `hostAuthUid` in the public room document.
- Seat bindings and root are provisioned by Firebase Admin SDK one-time bootstrap; conflicting identity mappings stop without overwrite.
- Tightens private role read/write rules to trusted seat binding, coordinator, existing mock seats, AFK-claim owner, or game-over seal. The old blanket read for missing authUid is removed.

## Unchanged
- `js/core/rules.js` must remain byte-identical; this patcher never edits it.
- No change to character abilities, action order, pass/speech order, public statements vs actual allocation, abstention legality, chip budget, score, or victory conditions.
- Cloudflare Worker and Gemini API model configuration are not changed.

## Known remaining boundary
- Parent `GudongOnlineGame/{roomDocId}` remains authenticated-client readable/writable to preserve the existing monolithic `Net.act()` transaction contract. A malicious participant may still tamper with non-ticket room state or disrupt a game.
- `_sealed` is reversible XOR obfuscation, not encryption. This patch protects vote tickets and their authority path; it does not turn all room state or private roles into server-confidential data.
- Full server-authoritative game-state security requires a separate backend migration.
