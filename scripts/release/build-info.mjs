import {execFileSync} from 'node:child_process'
import {mkdirSync, writeFileSync} from 'node:fs'
import {resolve, dirname} from 'node:path'
import {fileURLToPath} from 'node:url'

export function validKey(s) {
  const bytes = Buffer.from(s, 'base64')
  return bytes.length === 32 && bytes.some(Boolean) && bytes.toString('base64') === s
}

export function buildInfo(env) {
  const version = env.OFFLOOK_VERSION || '0.2.0'
  const n = env.OFFLOOK_BUILD_NUMBER || '200'
  const build = Number(n)
  const buildSha = env.GITHUB_SHA || execFileSync('git', ['rev-parse','HEAD'], {
    cwd: dirname(fileURLToPath(import.meta.url)), encoding:'utf8', env:{ PATH:process.env.PATH }
  }).trim()
  const defaultBase = env.PUBLISH === 'true' ? 'https://github.com/AFK-surf/offlook/releases/latest/download' : ''
  const feedBase = (env.OFFLOOK_FEED_BASE || defaultBase).replace(/\/+$/, '')
  const active = env.OFFLOOK_UPDATE_PUBLIC_KEY || ''
  const next = env.OFFLOOK_UPDATE_NEXT_PUBLIC_KEY || ''
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) || !/^[1-9]\d*$/.test(n) || build > 2147483647 ||
      !/^[a-f0-9]{40}$/.test(buildSha)) throw Error('Invalid version, build number or git SHA')
  if (feedBase && (!/^https:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\w.-]+)*$/i.test(feedBase) ||
      new URL(feedBase).href.replace(/\/$/, '') !== feedBase)) throw Error('Expected HTTPS feed base')
  if (env.PUBLISH === 'true' && /(^|\.)invalid\.?$/i.test(new URL(feedBase).hostname)) throw Error('Test URL in production')
  if ((active && !validKey(active)) || (next && !validKey(next))) throw Error('Invalid update key')
  return {version, build, buildSha, channel:'stable', feedBase, updateKeys:{active, next}}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]
  mkdirSync(dirname(file), {recursive:true})
  writeFileSync(file, JSON.stringify(buildInfo(process.env))+'\n')
}
