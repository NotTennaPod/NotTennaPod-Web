# Player and synchronization

The player owns the current episode for one signed-in account. The IndexedDB lease records which tab controls playback, the paused selection and the latest listening time and episode ID the profile has considered. Session rows and the journal keep listening that still needs to reach the server.

## Following another device

On startup, foreground, a new sync head or a pause, `followHeads` in [instance.ts](../src/player/instance.ts) asks the same player to refresh. [Player in engine.ts](../src/player/engine.ts) makes the decision in `#followListening` (PROTOCOL §8.7). It reads the summary and the candidate episode outside the command queue. The two views must describe the same server head. The latest listen must be newer than the one already considered, and the server view must cover the profile’s own saves.

The player checks the current selection, the person’s commands and the tab lease again before writing. In one transaction it closes the old session locally at its saved position and records a paused selection. The bar, full player and Media Session all read that selection. Only an explicit Play loads the new audio and starts a session. Changes to the position of the same episode use the existing paused position rule (§8.6), including local seeks.
