# Right-aligned user messages

This standalone preview changes only Pi's user-message display. It keeps prompt text left-aligned inside a right-aligned `You` card. It does not change the prompt sent to the model, assistant messages, or tool rows. It was tested with Pi 1.7.0 and Compact Tools 0.18.0.

From the repository root, try it for one session:

```bash
pi -e ./prototypes/right-message/right-message.mjs
```

Pi 1.7.0 has no public hook for this layout, so the preview uses a version-gated internal renderer. Other Pi versions and unsupported layouts keep the default display. The preview is not part of the Factorio extension or its npm package.

To run the renderer test without changing Factorio's dependencies:

```bash
tmp=$(mktemp -d)
cp prototypes/right-message/{right-message,verify}.mjs "$tmp/"
npm install --prefix "$tmp" --no-audit --no-fund \
  @earendil-works/pi-coding-agent@1.7.0 @earendil-works/pi-tui@1.7.0
node --test "$tmp/verify.mjs"
```
