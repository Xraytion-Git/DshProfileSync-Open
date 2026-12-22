/**
 * DSH Profile Sync — Shared constants and configuration defaults for the host half.
 */

/** Route prefix owned by this plugin. */
const ROUTE_BASE = '/plugins/dsh-profile-sync-open'

/** Files copied from the profile directory, in a stable order. */
const PROFILE_FILES = ['cordis.patch.yml', 'package.json', 'pnpm-workspace.yaml', 'cordis.yml']

/** Top-level harness-home directories mirrored into the repo. */
const HOME_DIRS = ['.agent-presets']

/** Harness-home file holding API keys / OAuth tokens. Opt-in, see syncCredentials. */
const CREDENTIALS_FILE = '.credentials.yaml'

/**
 * Every placeholder the exporter can emit. `dsh-sync.json` lists only the ones a
 * given payload actually contains — see the comment at its write site.
 */
const placeholderTokens = ['{{USERPROFILE}}', '{{NODE_EXE}}', '{{DSH_WORKSPACE}}']

/**
 * Dependencies that are referenced but never copied into `_linked`.
 *
 * `dsh-profile-sync-open` is listed here because this plugin syncs the profile it is
 * installed into. Its `package.json` entry must survive so the target machine
 * still installs it, but copying the source into `_linked` would make the target
 * install that stale copy instead of the repository's own `plugin/` directory —
 * and every save would then rewrite its own source.
 */
const SELF_PACKAGE = 'dsh-profile-sync-open'

/**
 * Dependencies dropped from both the manifest and the payload by default.
 * Empty on purpose: the generic plugin must not single out any plugin. Users
 * choose their own scope with sync-blacklist.json (or the legacy extraExcludes).
 */
const DEFAULT_EXCLUDES = []

/**
 * Per-instance sync scope, stored as `<repoDir>/sync-blacklist.json`.
 * Lives in the repository (not the profile) so every synced machine reads the
 * same scope, and so it survives exportProfile's payload rebuild. Managed from
 * the settings page; absent file means "sync everything" — generic installs
 * need no configuration to be useful.
 *
 * Keys:
 *   excludePlugins   — dependency ids: dropped from package.json, bundles,
 *                      _linked AND their cordis.patch.yml rows (full ban).
 *   excludePatchRows — cordis.patch.yml top-level row ids (presets, model
 *                      providers, ...) whose config must NOT leave this
 *                      machine, while the plugin itself still syncs.
 *   credentials      — same switch as the config key; the JSON wins when set.
 */
const BLACKLIST_FILE = 'sync-blacklist.json'

/** Apply defaults to whatever the row supplied. */
function resolveConfig(config) {
  const c = config ?? {}
  return {
    repoDir: typeof c.repoDir === 'string' ? c.repoDir : '',
    remote: typeof c.remote === 'string' ? c.remote : '',
    branch: typeof c.branch === 'string' && c.branch ? c.branch : 'main',
    pullOnStart: c.pullOnStart !== false,
    extraExcludes: Array.isArray(c.extraExcludes) ? c.extraExcludes.filter((x) => typeof x === 'string') : [],
    // Off by default: these are live secrets and git history is permanent.
    syncCredentials: c.syncCredentials === true,
  }
}

// ────────────────────────────────────────────────────────────── git helpers ──

export { ROUTE_BASE, PROFILE_FILES, HOME_DIRS, CREDENTIALS_FILE, placeholderTokens, SELF_PACKAGE, DEFAULT_EXCLUDES, BLACKLIST_FILE, resolveConfig }
