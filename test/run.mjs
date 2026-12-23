/** Run each standalone test file in order; stop at the first failure. */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const files = ['public-edition.test.mjs', 'first-run.test.mjs', 'integration.test.mjs', 'credentials.test.mjs', 'incremental.test.mjs', 'save-preflight.test.mjs', 'packed-repack.test.mjs']
for (const file of files) {
  console.log('\n=== ' + file + ' ===')
  const result = spawnSync(process.execPath, [path.join(here, file)], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
console.log('\nALL PUBLIC TEST SUITES PASSED')
