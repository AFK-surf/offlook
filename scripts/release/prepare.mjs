import {appendFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {buildInfo} from './build-info.mjs'
import {signingKey} from './publish-r2-release.mjs'

const env = process.env
const publish = env.PUBLISH === 'true'
const version = env.GITHUB_REF.startsWith('refs/tags/v') ? env.GITHUB_REF.slice(11) : env.INPUT_VERSION
const build = env.INPUT_BUILD || String(200 + Number(env.GITHUB_RUN_NUMBER))
if (!version || !build) throw Error('Version and build are required')
const info = buildInfo({...env, OFFLOOK_VERSION:version, OFFLOOK_BUILD_NUMBER:build})
const configured = info.feedBase && info.updateKeys.active && env.OFFLOOK_UPDATE_SIGNING_KEY
if (publish && (!configured || !env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID)) {
  throw Error('Production publishing needs the feed URL, update key pair and R2 credentials')
}
if (configured && signingKey(env.OFFLOOK_UPDATE_SIGNING_KEY).active !== info.updateKeys.active) {
  throw Error('Update signing key does not match the pinned key')
}
if (publish && new URL(info.feedBase).hostname.endsWith('.invalid')) throw Error('Test URL in production')
const nonce = configured ? '' : randomBytes(32).toString('hex')
if (nonce) console.log('Dry run with disposable test keys and an unreachable .invalid feed')
appendFileSync(env.GITHUB_OUTPUT, 'version='+version+'\nbuild='+build+'\nnonce='+nonce+'\n')
