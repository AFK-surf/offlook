import {appendFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {buildInfo} from './build-info.mjs'
import {resolvePlatforms, signingKey} from './publish-release.mjs'

const env = process.env
const publish = env.PUBLISH === 'true'
const platformsRaw = (env.INPUT_PLATFORMS || 'both').trim() || 'both'
const selected = resolvePlatforms(platformsRaw)
const version = publish ? env.INPUT_VERSION : (env.INPUT_VERSION || '0.0.0')
const build = publish
  ? env.INPUT_BUILD
  : (env.INPUT_BUILD || String(200 + Number(env.GITHUB_RUN_NUMBER || 1)))
if (!version || !build) throw Error('Version and build are required')
const nonce = publish ? '' : randomBytes(32).toString('hex')
const info = buildInfo({
  ...(publish ? env : {GITHUB_SHA:env.GITHUB_SHA}),
  OFFLOOK_VERSION:version, OFFLOOK_BUILD_NUMBER:build
})
if (publish) {
  if (!info.feedBase || !info.updateKeys.active || !env.OFFLOOK_UPDATE_SIGNING_KEY) {
    throw Error('Production publishing needs an update key pair')
  }
  if (signingKey(env.OFFLOOK_UPDATE_SIGNING_KEY).active !== info.updateKeys.active) {
    throw Error('Update signing key does not match the pinned key')
  }
}
if (nonce) console.log('Dry run with disposable test keys and an unreachable .invalid feed')
appendFileSync(
  env.GITHUB_OUTPUT,
  'version=' + version + '\n' +
  'build=' + build + '\n' +
  'nonce=' + nonce + '\n' +
  'platforms=' + platformsRaw + '\n' +
  'build_macos=' + selected.includes('macos-arm64') + '\n' +
  'build_windows=' + selected.includes('windows-x64') + '\n'
)
