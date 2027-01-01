import {appendFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {buildInfo} from './build-info.mjs'
import {signingKey} from './publish-release.mjs'

const env = process.env
const publish = env.PUBLISH === 'true'
const version = env.GITHUB_REF.startsWith('refs/tags/v') ? env.GITHUB_REF.slice(11) : env.INPUT_VERSION
const build = env.INPUT_BUILD || String(200 + Number(env.GITHUB_RUN_NUMBER))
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
appendFileSync(env.GITHUB_OUTPUT, 'version='+version+'\nbuild='+build+'\nnonce='+nonce+'\n')
