import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const lib = path.join(repoRoot, 'lib')
const imp = (f) => import(pathToFileURL(path.join(lib, f)).href)
const P = (...a) => console.log(...a)
const cred = await imp('credentials.js')

// ───────────────────────── pure helper tests ─────────────────────────
const sample = [
  'version: 1',
  'records:',
  '  session/demo:',
  '    kind: token',
  '    payload:',
  '      secret: keep-record',
  'refs:',
  '  ALPHA_API_KEY: alpha-secret',
  '  ALPHA_API_KEY_EXTRA: prefix-secret-stays',
  "  'QUOTED_KEY': 'quoted-value'",
  '  BETA_API_KEY: beta-secret',
  '  UNBOUND_KEY: unbound-secret',
].join('\n') + '\n'
const providers = [
  { id: 'alpha', label: 'Alpha', apiKeyEnv: 'ALPHA_API_KEY' },
  { id: 'beta', label: 'Beta', apiKeyEnv: 'BETA_API_KEY' },
  { id: 'shared-a', label: 'Shared A', apiKeyEnv: 'ALPHA_API_KEY' },
]
assert.deepEqual([...cred.excludedCredentialRefs(providers, ['beta'], ['UNBOUND_KEY'])].sort(), ['BETA_API_KEY', 'UNBOUND_KEY'])
assert.deepEqual([...cred.excludedCredentialRefs(providers, ['alpha'], [])], [], 'a ref shared by an included provider must stay synced')
assert.deepEqual([...cred.excludedCredentialRefs(providers, ['beta', 'shared-a'], [])], ['BETA_API_KEY'], 'shared-a alone stays synced through included alpha')
assert.deepEqual([...cred.excludedCredentialRefs(providers, ['alpha', 'beta', 'shared-a'], [])].sort(), ['ALPHA_API_KEY', 'BETA_API_KEY'])
assert.equal(cred.filterCredentialsText(sample, []), sample, 'no exclusions must be byte-for-byte legacy behavior')
const f1 = cred.filterCredentialsText(sample, ['ALPHA_API_KEY', 'BETA_API_KEY', 'UNBOUND_KEY'])
assert.deepEqual(cred.credentialRefKeys(f1), ['ALPHA_API_KEY_EXTRA', 'QUOTED_KEY'])
assert.ok(!f1.includes('alpha-secret') && !f1.includes('beta-secret') && !f1.includes('unbound-secret'))
assert.ok(f1.includes('keep-record') && f1.includes('prefix-secret-stays') && f1.includes('quoted-value'))
assert.ok(f1.includes('version: 1') && f1.includes('records:'))
const m1 = cred.mergeCredentialFiles(f1, sample, ['ALPHA_API_KEY', 'BETA_API_KEY', 'UNBOUND_KEY'])
assert.deepEqual(cred.credentialRefKeys(m1), ['ALPHA_API_KEY_EXTRA', 'QUOTED_KEY', 'ALPHA_API_KEY', 'BETA_API_KEY', 'UNBOUND_KEY'])
assert.ok(m1.includes('alpha-secret') && m1.includes('beta-secret') && m1.includes('unbound-secret'))
assert.ok(m1.includes('keep-record'))
assert.equal(cred.filterCredentialsText(m1, ['ALPHA_API_KEY', 'BETA_API_KEY', 'UNBOUND_KEY']), f1, 'merge -> filter must round-trip the payload exactly')
const legacyMerged = cred.mergeCredentialFiles(sample, sample, ['ALPHA_API_KEY', 'BETA_API_KEY', 'UNBOUND_KEY'])
assert.deepEqual(cred.credentialRefKeys(legacyMerged), ['ALPHA_API_KEY_EXTRA', 'QUOTED_KEY', 'ALPHA_API_KEY', 'BETA_API_KEY', 'UNBOUND_KEY'], 'merge must strip excluded refs from an unfiltered/legacy cloud file before re-adding local values (no duplicates)')
assert.equal(cred.mergeCredentialFiles(sample, sample, []), sample, 'no exclusions keeps raw cloud copy behavior')
const allOut = cred.filterCredentialsText(sample, ['ALPHA_API_KEY', 'ALPHA_API_KEY_EXTRA', 'QUOTED_KEY', 'BETA_API_KEY', 'UNBOUND_KEY'])
assert.ok(allOut.includes('refs: {}'), 'all refs excluded should leave an empty valid mapping')
assert.ok(!allOut.includes('alpha-secret') && !allOut.includes('quoted-value'))
const allBack = cred.mergeCredentialFiles(allOut, sample, ['ALPHA_API_KEY', 'ALPHA_API_KEY_EXTRA', 'QUOTED_KEY', 'BETA_API_KEY', 'UNBOUND_KEY'])
assert.equal(cred.filterCredentialsText(allBack, ['ALPHA_API_KEY', 'ALPHA_API_KEY_EXTRA', 'QUOTED_KEY', 'BETA_API_KEY', 'UNBOUND_KEY']), allOut)
assert.ok(allBack.includes('keep-record'))
assert.throws(() => cred.filterCredentialsText('version: 1\nrefs: {ALPHA_API_KEY: secret}\n', ['ALPHA_API_KEY']), /凭据同步范围/, 'unknown flow-style refs must fail closed')
assert.equal(cred.filterCredentialsText('version: 1\nrefs: {ALPHA_API_KEY: secret}\n', []).includes('secret'), true, 'legacy raw copy still applies with no exclusions')
assert.equal(cred.credentialRefKeys('version: 1\nrecords: {}\nrefs: {}\n').length, 0)
const patchSample = [
  '- id: unrelated',
  '  config:',
  '    providers:',
  '      should-not-appear:',
  '        apiKeyEnv: NOPE',
  '- id: llm-pi-ai',
  '  config:',
  '    providers:',
  '      "quoted-provider":',
  "        displayName: '带 空格 的名字'",
  '        apiKeyEnv: "Q_KEY"',
  '        models:',
  '          - id: some-model',
  '      plain:',
  '        displayName: 普通名字',
  '        apiKeyEnv: P_KEY',
  '- id: after',
  '  config: {}',
].join('\n') + '\n'
assert.deepEqual(cred.parseProvidersFromPatch(patchSample), [
  { id: 'quoted-provider', label: '带 空格 的名字', apiKeyEnv: 'Q_KEY' },
  { id: 'plain', label: '普通名字', apiKeyEnv: 'P_KEY' },
])
assert.deepEqual(cred.parseProvidersFromPatch('- id: llm-pi-ai\n  config:\n    providers: {}\n'), [])
assert.throws(() => cred.parseProvidersFromPatch('- id: llm-pi-ai\n  config:\n    providers: {plain: {apiKeyEnv: P_KEY}}\n'), /凭据同步范围/, 'unknown provider layout must fail closed')
assert.equal(cred.parseProvidersFromPatch('- id: llm-pi-ai\n  config:\n    model: x\n').length, 0)
P('credential pure helpers ok')

// ───────────────────────── end-to-end fixture ─────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dps-cred-'))
const home = path.join(root, 'home')
const work = path.join(root, 'work')
const bare = path.join(root, 'remote.git')
const profile = 'credtest'
const prof = path.join(home, 'profiles', profile)
fs.mkdirSync(prof, { recursive: true })
fs.mkdirSync(work, { recursive: true })
process.env.DSH_HOME = home
process.env.DSH_PROFILE = profile

const providerBlock = [
  '- id: llm-pi-ai',
  "  name: '@deepseek-ai/dsh-llm-pi-ai'",
  '  config:',
  '    providers:',
  '      xiaomi:',
  '        apiKeyEnv: XIAOMI_API_KEY',
  '        models:',
  '          - id: mimo-a',
  '      xiaomi-token-plan-cn:',
  '        apiKeyEnv: XIAOMI_TOKEN_PLAN_CN_API_KEY',
  '        models:',
  '          - id: mimo-plan-a',
  '      "quoted-provider":',
  "        displayName: 'Quoted Provider'",
  '        apiKeyEnv: "QUOTED_API_KEY"',
  '        models:',
  '          - id: quoted-model',
  '      xiaomix:',
  '        displayName: X',
  '        apiKeyEnv: XIAOMIX_API_KEY',
  '        models:',
  '          - id: x-model',
  '      agnes:',
  '        displayName: Agnes',
  '        apiKeyEnv: AGNES_API_KEY',
  '      baidu:',
  '        displayName: 百度千帆',
  '        apiKeyEnv: BAIDU_API_KEY',
  '      shared-a:',
  '        apiKeyEnv: SHARED_API_KEY',
  '      shared-b:',
  '        apiKeyEnv: SHARED_API_KEY',
  '      absent-key-provider:',
  '        apiKeyEnv: NOT_PRESENT_KEY',
  '      ignored-nested:',
  '        api: openai-completions',
  '        models:',
  '          - id: nested-model',
  '            extra:',
  '              apiKeyEnv: SHOULD_NOT_BE_READ_FROM_MODELS',
].join('\n') + '\n'
fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), providerBlock)
fs.writeFileSync(path.join(prof, 'cordis.yml'), '[]\n')
fs.writeFileSync(path.join(prof, 'package.json'), JSON.stringify({ name: 'dsh-profile-credtest', private: true, version: '0.0.1', dependencies: {} }, null, 2))
fs.writeFileSync(path.join(prof, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')

const credsV1 = [
  'version: 1',
  'records:',
  '  client-connection/browser-session:',
  '    kind: token',
  '    payload:',
  '      version: 1',
  "      secret: 'fake-record-secret-v1'",
  'refs:',
  "  DEEPSEEK_API_KEY: 'fake-deepseek-local-v1'",
  "  XIAOMI_API_KEY: 'fake-xiaomi-v1'",
  "  XIAOMI_TOKEN_PLAN_CN_API_KEY: 'fake-plan-v1'",
  '  "QUOTED_API_KEY": \'fake-quoted-v1\'',
  "  XIAOMIX_API_KEY: 'fake-xiaomix-local-v1'",
  "  AGNES_API_KEY: 'fake-agnes-v1'",
  "  BAIDU_API_KEY: 'fake-baidu-v1'",
  "  SHARED_API_KEY: 'fake-shared-v1'",
  "  XIAOMI_API_KEY_OLD: 'fake-similar-key-v1'",
  "  UNBOUND_EXTRA_KEY: 'fake-unbound-v1'",
].join('\n') + '\n'
const liveCred = path.join(home, '.credentials.yaml')
fs.writeFileSync(liveCred, credsV1)

const g = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' })
g(work, ['init', '--initial-branch=main'])
g(work, ['config', 'user.name', 'Tester'])
g(work, ['config', 'user.email', 'tester@example.invalid'])
fs.writeFileSync(path.join(work, 'sync-blacklist.json'), JSON.stringify({ excludePlugins: [], excludePatchRows: [] }, null, 2) + '\n')
g(work, ['add', '-A']); g(work, ['commit', '-m', 'init'])
execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { cwd: root })
g(work, ['remote', 'add', 'origin', bare]); g(work, ['push', '-u', 'origin', 'main'])

const { createSyncService } = await imp('service.js')
const { resolveConfig } = await imp('config.js')
const { readSyncScope, writeSyncScope, scopeFlags, mergeScopeUpdate } = await imp('scope.js')
const config = resolveConfig({ repoDir: work, remote: bare, branch: 'main', pullOnStart: false })
const service = createSyncService({}, config, work)
const EXCLUDED_PROVIDERS = ['xiaomix', 'shared-a']
const EXCLUDED_REFS = ['DEEPSEEK_API_KEY', 'UNBOUND_EXTRA_KEY']
const EXCLUDE_ALL = [...EXCLUDED_PROVIDERS, ...EXCLUDED_REFS]

let st = await service.status()
assert.equal(st.ok, true)
assert.deepEqual(st.credentialProviders.map((p) => p.id), ['xiaomi', 'xiaomi-token-plan-cn', 'quoted-provider', 'xiaomix', 'agnes', 'baidu', 'shared-a', 'shared-b', 'absent-key-provider', 'ignored-nested'])
assert.equal(st.credentialProviders.find((p) => p.id === 'quoted-provider').label, 'Quoted Provider')
assert.equal(st.credentialProviders.find((p) => p.id === 'quoted-provider').apiKeyEnv, 'QUOTED_API_KEY')
assert.equal(st.credentialProviders.find((p) => p.id === 'baidu').label, '百度千帆')
assert.equal(st.credentialProviders.find((p) => p.id === 'xiaomix').label, 'X')
assert.deepEqual(st.credentialOtherRefs, ['DEEPSEEK_API_KEY', 'XIAOMI_API_KEY_OLD', 'UNBOUND_EXTRA_KEY'])
const statusJson = JSON.stringify(st)
assert.ok(!statusJson.includes('fake-record-secret') && !statusJson.includes('fake-xiaomi-v1') && !statusJson.includes('fake-deepseek'), 'status must expose names only, never credential values')
assert.equal(st.scopeItems.find((x) => x.id === 'credentials').enabled, false)
P('status supplier names:', st.credentialProviders.length, 'providers;', st.credentialOtherRefs.length, 'unbound refs; credentials off initially')

// Turn credentials on and exclude two providers + two unbound refs.
await writeSyncScope(work, {
  excludePlugins: [], excludePatchRows: [], excludePresets: [],
  excludeCredentialProviders: EXCLUDED_PROVIDERS, excludeCredentialRefs: EXCLUDED_REFS,
  scopes: { plugins: true, dshSettings: true, credentials: true },
})
let sc = await readSyncScope(work)
assert.equal(scopeFlags(sc, {}).credentials, true)
assert.deepEqual(sc.excludeCredentialProviders, EXCLUDED_PROVIDERS)
assert.deepEqual(sc.excludeCredentialRefs, EXCLUDED_REFS)
const onlyProviderBody = mergeScopeUpdate(sc, { excludeCredentialProviders: ['xiaomi'] })
assert.deepEqual(onlyProviderBody.excludeCredentialProviders, ['xiaomi'])
assert.deepEqual(onlyProviderBody.excludeCredentialRefs, EXCLUDED_REFS, 'partial update must keep the other credential list')
assert.deepEqual(mergeScopeUpdate(sc, { excludeCredentialRefs: ['ONLY_THIS'] }).excludeCredentialProviders, EXCLUDED_PROVIDERS)
let s1 = await service.save('cred v1')
assert.equal(s1.ok, true); assert.equal(s1.step, 'pushed')
assert.equal(fs.readFileSync(liveCred, 'utf8'), credsV1, 'save must not mutate the live credential file')

const payloadCred = path.join(work, 'payload', '.credentials.yaml')
let payloadText = fs.readFileSync(payloadCred, 'utf8')
let pKeys = cred.credentialRefKeys(payloadText)
const expectedKeys = ['XIAOMI_API_KEY', 'XIAOMI_TOKEN_PLAN_CN_API_KEY', 'QUOTED_API_KEY', 'AGNES_API_KEY', 'BAIDU_API_KEY', 'SHARED_API_KEY', 'XIAOMI_API_KEY_OLD']
assert.deepEqual(pKeys, expectedKeys)
for (const gone of ['fake-deepseek-local-v1', 'fake-unbound-v1', 'fake-xiaomix-local-v1']) assert.ok(!payloadText.includes(gone), 'excluded secret leaked into payload')
for (const kept of ['fake-xiaomi-v1', 'fake-baidu-v1', 'fake-shared-v1', 'fake-record-secret-v1', 'fake-similar-key-v1']) assert.ok(payloadText.includes(kept), 'included credential missing from payload')
assert.ok(payloadText.includes('records:'))
let st1 = await service.status()
assert.equal(st1.sync.inSync, true); assert.equal(st1.sync.state, 'in-sync')
P('save filtered payload: kept', pKeys.length, 'refs + records; shared ref kept; excluded refs absent; status in-sync')

// Rotating local-only (excluded) values must not create a pending sync.
let live = fs.readFileSync(liveCred, 'utf8')
live = live.replace('fake-xiaomix-local-v1', 'fake-xiaomix-local-v2').replace('fake-deepseek-local-v1', 'fake-deepseek-local-v2')
fs.writeFileSync(liveCred, live)
let st2 = await service.status()
assert.equal(st2.sync.inSync, true, 'changes confined to excluded refs must stay in-sync')
let noop = await service.save('should not create a commit')
assert.equal(noop.ok, true); assert.equal(noop.step, 'noop')
assert.ok(!fs.readFileSync(payloadCred, 'utf8').includes('fake-xiaomix-local-v2'))
P('local-only rotation ignored by status/save')

// Rotating an included value is detected, then saved; excluded values stay local.
live = live.replace('fake-xiaomi-v1', 'fake-xiaomi-v2')
fs.writeFileSync(liveCred, live)
let st3 = await service.status()
assert.equal(st3.sync.inSync, false); assert.equal(st3.sync.state, 'local-changed')
assert.ok(st3.sync.changes.includes('.credentials.yaml'))
let s2 = await service.save('cred v2')
assert.equal(s2.ok, true); assert.equal(s2.step, 'pushed')
payloadText = fs.readFileSync(payloadCred, 'utf8')
assert.ok(payloadText.includes('fake-xiaomi-v2') && !payloadText.includes('fake-xiaomi-v1'))
assert.ok(!payloadText.includes('fake-xiaomix-local-v2') && !payloadText.includes('fake-deepseek-local-v2'))
assert.ok(fs.readFileSync(liveCred, 'utf8').includes('fake-xiaomix-local-v2') && fs.readFileSync(liveCred, 'utf8').includes('fake-deepseek-local-v2'))
assert.equal((await service.status()).sync.inSync, true)
P('included-key edit saved as v2; local-only keys still untouched')

// Simulate a cloud machine committing credential changes (unfiltered legacy-style
// payload that still contains excluded secrets). Pull must keep local-only values
// and apply cloud values for included refs/records.
const other = path.join(root, 'other')
g(root, ['clone', bare, other])
g(other, ['config', 'user.name', 'Cloud']); g(other, ['config', 'user.email', 'cloud@example.invalid'])
const otherPayload = path.join(other, 'payload', '.credentials.yaml')
let cloud = fs.readFileSync(otherPayload, 'utf8').replace(/\r\n/g, '\n')
cloud = cloud.replace('fake-xiaomi-v2', 'fake-xiaomi-cloud-v3')
  .replace('fake-baidu-v1', 'fake-baidu-cloud-v3')
  .replace('fake-record-secret-v1', 'fake-record-secret-cloud-v3')
const cloudLines = cloud.split('\n')
const agnesAt = cloudLines.findIndex((l) => l.trim().startsWith('AGNES_API_KEY:'))
assert.ok(agnesAt >= 0)
cloudLines.splice(agnesAt, 1)
cloud = cloudLines.join('\n')
assert.ok(cloud.includes('\nrefs:\n'))
cloud = cloud.replace('\nrefs:\n', "\nrefs:\n  XIAOMIX_API_KEY: 'fake-cloud-xiaomix-LEAK'\n  DEEPSEEK_API_KEY: 'fake-cloud-deepseek-LEAK'\n  UNBOUND_EXTRA_KEY: 'fake-cloud-unbound-LEAK'\n")
fs.writeFileSync(otherPayload, cloud)
g(other, ['add', '-A']); g(other, ['commit', '-m', 'cloud credential change']); g(other, ['push', 'origin', 'main'])

let pulled = await service.pull()
assert.equal(pulled.ok, true)
assert.ok(pulled.imported, 'pull should have imported the payload')
live = fs.readFileSync(liveCred, 'utf8')
assert.ok(live.includes('fake-xiaomix-local-v2'), 'excluded provider key must survive pull')
assert.ok(live.includes('fake-deepseek-local-v2'), 'excluded unbound key must survive pull')
assert.ok(live.includes('fake-unbound-v1'), 'other excluded unbound key must survive pull')
assert.ok(!live.includes('fake-cloud-xiaomix-LEAK') && !live.includes('fake-cloud-deepseek-LEAK') && !live.includes('fake-cloud-unbound-LEAK'), 'cloud value for excluded key must never overwrite local')
assert.ok(live.includes('fake-xiaomi-cloud-v3') && live.includes('fake-baidu-cloud-v3') && live.includes('fake-record-secret-cloud-v3'), 'included cloud refs/records applied')
assert.ok(live.includes('fake-shared-v1') && live.includes('fake-quoted-v1') && live.includes('fake-similar-key-v1'))
assert.ok(!cred.credentialRefKeys(live).includes('AGNES_API_KEY'), 'included ref removed in cloud must follow cloud (be removed locally)')
assert.ok(!live.includes('fake-agnes-v1'))
P('pull merge:', cred.credentialRefKeys(live).length, 'refs; local-only preserved; cloud included applied')

let st4 = await service.status()
assert.equal(st4.sync.inSync, false)
assert.equal(st4.sync.state, 'local-changed')
assert.ok(st4.sync.changes.includes('.credentials.yaml'), 'legacy cloud payload still carries excluded secrets, so a sanitizing save is pending')
let s3 = await service.save('cred sanitize')
assert.equal(s3.ok, true); assert.equal(s3.step, 'pushed')
payloadText = fs.readFileSync(payloadCred, 'utf8')
assert.ok(!payloadText.includes('fake-cloud-xiaomix-LEAK') && !payloadText.includes('fake-cloud-deepseek-LEAK') && !payloadText.includes('fake-cloud-unbound-LEAK'))
assert.ok(payloadText.includes('fake-xiaomi-cloud-v3') && payloadText.includes('fake-baidu-cloud-v3') && payloadText.includes('fake-record-secret-cloud-v3'))
assert.ok(!cred.credentialRefKeys(payloadText).includes('AGNES_API_KEY'))
live = fs.readFileSync(liveCred, 'utf8')
assert.ok(live.includes('fake-xiaomix-local-v2') && live.includes('fake-deepseek-local-v2') && live.includes('fake-unbound-v1'))
let st5 = await service.status()
assert.equal(st5.sync.inSync, true); assert.equal(st5.sync.state, 'in-sync')
P('legacy payload sanitized on next save; excluded local keys still intact; status in-sync')

// ───────────────────────── UI / gating static checks ─────────────────────────
const clientSrc = fs.readFileSync(path.join(lib, 'client.js'), 'utf8')
assert.ok(clientSrc.includes("credScopeTitle: 'API 供应商同步范围'"))
assert.ok(clientSrc.includes("const credentialsEnabled = scopeItems.some((item) => item.id === 'credentials' && item.enabled)"))
assert.ok(clientSrc.includes("state && stateOk && credentialsEnabled ? h('div', { className: 'dps-cred' }"))
assert.ok(clientSrc.includes("onChange: (checked) => toggleCredentialProvider(p.id, checked)"))
assert.ok(clientSrc.includes("onChange: (checked) => toggleCredentialRef(ref, checked)"))
assert.ok(clientSrc.includes("JSON.stringify({ excludeCredentialProviders: next })"))
assert.ok(clientSrc.includes("JSON.stringify({ excludeCredentialRefs: next })"))
assert.ok(clientSrc.includes("checked: !excludedCredProviders.includes(p.id)"))
assert.ok(clientSrc.includes("checked: !excludedCredRefs.includes(ref)"))
assert.ok(clientSrc.includes("'excludeCredentialProviders', 'excludeCredentialRefs'"))
P('client static checks passed')

// Keep the temp fixture out of the transcript; it contains fake-only values.
P('ALL CREDENTIAL SCOPE TESTS PASSED. sandbox:', root)
