# v10.11.4 patchset validation report

## Executed in this session

| Check | Result | Notes |
|---|---:|---|
| `node --check` on every `.js` / `.cjs` file in the patchset | PASS | Includes the patcher, Admin bootstrap utility, browser voice adapter, security module and tests. |
| `tests/offline-voice-regression.cjs` | PASS | Mock BrowserWhisper/VAD: model load, VAD lazy init, Chinese PCM transcription, stop flush and abort discard. No audio or ASR request sent to an external API. |
| `tests/patchset-static-regression.cjs` | PASS | Static checks for immutable ticket authorization roots, all-human commitment markers before seal, local PCM ASR, service-worker runtime cache and no game-rules write in patcher. |
| Source anchor preflight | PASS | The exact v10.11.3 GitHub `js/net.js` blob was inspected; all exact replacement anchors used by the patcher were present with the expected occurrence counts. Baseline blob SHA: `e2497527e159964d47a487011d838edada382466`. |
| `js/core/rules.js` protection | PASS by patcher guard | Patcher refuses to run unless the source checksum is `0c1e6b8e8605098a3b848c7958ebbac6c69ad110ece10f84c39efadee1e94b16`; it does not write that file. |

## Not executed / not claimed

- Firebase Rules Emulator: not run. This runtime has no `firebase`, `@firebase/rules-unit-testing`, or `firebase-tools` packages installed. The emulator regression test is included for execution in the full project.
- Production Firebase: not connected. No Rules were published and no live ticket writes/reads were attempted.
- Browser microphone, WebGPU, real Whisper inference, device memory/performance and offline-after-reload: not run on an actual browser/device.
- No real Gemini API requests were made.
- The patcher was syntax-checked and all its exact anchors were checked against the remote v10.11.3 source, but it was not applied to a full local clone in this environment. It is intentionally fail-closed and checks the base version plus `js/core/rules.js` SHA before writing.
- GitHub branch/PR creation was unavailable: the connected GitHub integration returned HTTP 403 for branch creation. Remote `main` was not modified.

## Emulator tests included

`tests/firestore-rules-emulator.cjs` checks:

- each human can create/read only their own private receipt;
- another player cannot read the receipt before the trusted seal;
- public `hostAuthUid` / `hostId` edits do not transfer coordinator authority;
- an untrusted client cannot create a trusted seal;
- even the trusted coordinator cannot mint a seal until every currently listed human seat has an appropriate commitment marker;
- client-side seat/UID binding creation is denied, including by the coordinator;
- identity-vote receipts follow the same owner-only and all-human-marker seal barrier;
- a public seal hint alone does not create a trusted seal or block a legitimate next-round receipt;
- private role reads are limited to the bound player.

Run it using the command in `README-v10.11.4.md` after installing the Firebase Emulator dependencies.
