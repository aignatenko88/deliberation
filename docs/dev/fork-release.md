# Release on this fork

The release workflows are switched off here, so a merge to `master` releases nothing. Users who installed the plugin from GitHub get new code only when the version number changes: Claude Code compares that number, not the commit.

## Release

1. On a branch from `master`, list what changed since the last release, for the pull request:

   ```bash
   git log --format='- %s' "$(git log -1 --format=%H -- version.json)"..HEAD
   ```
2. Pick the next number: a new feature raises the middle part, a fix the last one.

   ```bash
   npm run release:version -- 4.11.0
   ```

   This writes `version.json` and every file that mirrors it, and stages them. It refuses a number that is not newer.
3. Run `npm run check` and `npm run sync:check`.
4. Commit as `chore(release): v4.11.0` and open a pull request with the list, in words that users understand.
5. After the merge, users with auto-update get it by the next start of Claude Code.

`CHANGELOG.md` and the npm package belong to the upstream release and stay as they are.

## Undo a release

Revert the faulty commits and release the result under a new, higher number. Do not reuse a number: a user who already has it keeps the old copy.

## Give the plugin to a whole organization

An owner of a Claude Team or Enterprise organization can install it for every member, with automatic updates and nothing to do for the member. Under **Organization settings > Claude Code > Managed settings**:

```json
{
  "extraKnownMarketplaces": {
    "antonbabenko-deliberation": {
      "source": { "source": "github", "repo": "aignatenko88/deliberation" },
      "autoUpdate": true
    }
  },
  "enabledPlugins": { "deliberation@antonbabenko-deliberation": true }
}
```

Each member still needs a reviewer: a Gemini API key or a Codex login, set up once with `/deliberation:setup`. See [Manage plugins for your organization](https://code.claude.com/docs/en/plugins/org).
