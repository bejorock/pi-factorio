# Attached child ask prototype

Run from the checkout after `npm ci`. Start a separate Pi session with only this demo extension, then enter `/factorio-rpc-demo`:

```sh
./node_modules/.bin/pi --offline --no-session --no-extensions -e ./prototypes/attached-ask/parent.ts
```

The child asks whether you would run the focused tests or the full suite. Pick either option and Pi reports what the child received. Press Esc to cancel instead. No model is called and neither option runs tests or authorizes an action. The child runs offline with tools disabled, an isolated temporary agent directory, and no saved session.

The child uses Pi's `select` UI request on stdout. The parent displays it as a one-question Factorio questionnaire and sends one `extension_ui_response` to that child's stdin using the original RPC request ID. The child confirms what it received. Parent event subscribers get only the existing `opened`/`closed` payloads. A child exit cancels the parent dialog; a parent runtime reload cancels the dialog and returns cancellation if the child is still connected. Late UI replies do not change that outcome. As with local ask, interactive Pi can require an active operation to finish before it allows `/reload`.

Verify with `node --test test/attached-ask.test.mjs`. The tests use real Pi RPC child processes and a Pi SDK parent with a simulated dialog, so no API key or terminal input is required.

This is a checkout-only test of one attached child and one fixed question, not a general transport or a permission boundary. It accepts only the demo fixture's question, has no reconnect or persistence, and is excluded from the npm tarball. Pi 1.6.1's `RpcClient` does not expose an extension UI reply method, so this small proof uses the documented JSONL records directly. `../pi-workflow`'s request matching and cancellation were references; its filesystem channel was not copied.
