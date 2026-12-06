# Fast Video Loading – Privacy policy

Last updated: 6 December 2026

Fast Video Loading does not collect, send or sell any data about you.

## What the extension stores, only on your computer

- **Sites you turned on.** The extension keeps the list of sites where you turned it on, so it
  knows where to work.
- **Settings.** It also keeps your settings, such as connections, memory and disk cache size.
- **Per-site totals.** For each site, it counts how many videos loaded and how much data, and
  shows these numbers on the settings page. "Reset" deletes them.
- **Connection counts per video server.** It remembers the number of connections that loaded
  fastest from each server, so the next video starts at that number.
- **Disk cache.** Parts of videos you watched are kept in the browser's storage for this
  extension, so seeking back or watching again does not load them twice. Its size is set in
  Settings; 0 turns it off, and "Clear disk cache" deletes it.

All of this stays in the browser's storage for this extension. Removing the extension deletes
it.

## Network use

The extension downloads only the videos the page you are on is already playing, from the same
servers the page uses, with the same address and referrer the page would send. It splits each
download into several parts that load at the same time. It makes no other network requests.
It has no analytics, no ads, no tracking and no remote code.

## Permissions

- **Access to all sites (optional):** the browser asks for this when you turn the extension on
  for a site for the first time. The extension needs it because video players often load from
  other domains than the page. It acts only on the sites you turned on, and on the players
  those sites embed.
- **Storage:** for the settings and data listed above.
- **Scripting:** to add the extension's scripts to the sites you turned on.
- **Declarative Net Request:** to send the page's referrer with the extension's video
  requests, so servers that check the referrer still answer.
- **Context menus, active tab:** for the right-click item and the toolbar button that turn
  the current site on or off.

## Contact

Questions: open an issue at https://github.com/ulysis022219/fast-video-loading/issues.
