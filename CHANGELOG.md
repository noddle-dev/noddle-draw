# Changelog

Notable changes to noddle draw. Dates are release dates; the hosted version at
<https://draw.noddle.dev> always runs `main`.

## Unreleased

### Added

- **Command palette** (`⌘K`): actions, tools, shapes, pages, Library pieces and
  recent boards in one search box. Prefixes narrow it: `>` commands, `@` shapes,
  `#` pages, `+` Library.
- **Minimap** (`⌥M`) with click, drag and keyboard navigation.
- **X-ray** (`⇧X`): switch a shape off and see what breaks with it, or colour the
  board by owner, tech or role. Nothing is saved to the board.
- **Replay drawing** (`⇧R`): the page redraws itself in flow order.
- **Follow and react**: click someone's avatar to follow their view, or send a
  quick reaction. Works on view-only links too.
- **AI edits you can see**: shapes the AI just touched are inked in for everyone
  in the room.
- **New with AI**: attach or paste a reference picture, pick a colour style or a
  diagram type, preview sketches before converting them, and see past uploads
  next to the boards they became. While the model works you see a real clock,
  and you can stop waiting without losing the board.
- Slide changes in Present glide between pages.
- MCP `patch_board` accepts a bare node id as an edge end.
- `npm run check:logic` checks the logic behind X-ray, replay and the palette.

### Changed

- Text→diagram and image→diagram use the full shape catalog, containers and the
  editor's own palette. Overlaps and cramped labels are repaired on the server.
- AI chat edits send only what changed. Fields the AI does not mention keep their
  value, and only shapes it added may be moved.
- draw.io import: nested groups, hidden cells, transparent text and points inside
  groups land where they should. Damaged numbers no longer break an import.
- PNG export picks a smaller scale when a page is too large for the browser.
- A dropped connection comes back with increasing pauses and keeps edits made
  while offline.
- The default Anthropic model for your own key is `claude-opus-5`.

### Fixed

- A brand-new board can be presented without reloading it first.
- Undo no longer loses a move made just before switching pages.
- On a phone, the menu and the Library are no longer covered by the tool bar.
- Two saves at the same moment no longer lose a board in file storage.

### Security

- Custom AI base URLs must be `https` and public. Self-hosters with a model
  server on their own network set `AI_ALLOW_PRIVATE_BASE_URL=1`.
- Request bodies and draw.io files have size limits that hold while they arrive.
- Per-visitor limits use only the address a trusted proxy reports. Behind your own
  proxy, set `NODDLE_TRUST_X_REAL_IP=1`.
- Live rooms accept only this site's own pages, limit how fast a connection may
  send, and re-check the board's link policy while open.
- Drawings load nothing from other sites: only local references and embedded
  images are kept in SVG and board data.
- Baseline security headers on every response, and dependencies without known
  advisories.
