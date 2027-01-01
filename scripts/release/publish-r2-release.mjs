import {createHash, createPrivateKey, createPublicKey, sign, verify} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {resolve, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildInfo, validKey} from './build-info.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const platforms = ['macos-arm64','windows-x64']

// Only rehearsal packages use the per-run public nonce. It never protects a real feed.
export function rehearsal(env) {
  if (!env.OFFLOOK_TEST_NONCE) return env
  const seed = createHash('sha256').update('offlook-dry-run:'+env.OFFLOOK_TEST_NONCE).digest('base64')
  return {...env,OFFLOOK_UPDATE_SIGNING_KEY:seed,OFFLOOK_UPDATE_PUBLIC_KEY:signingKey(seed).active,
    OFFLOOK_UPDATE_NEXT_PUBLIC_KEY:'',OFFLOOK_FEED_BASE:'https://offlook.invalid'}
}

export function signingKey(seed) {
  if (!seed || !validKey(seed)) throw Error('Expected a 32-byte base64 Ed25519 seed')
  const privateKey = createPrivateKey({format:'der', type:'pkcs8', key:Buffer.concat([
    Buffer.from('302e020100300506032b657004220420','hex'), Buffer.from(seed,'base64')
  ])})
  const publicKey = createPublicKey(privateKey)
  const active = publicKey.export({format:'jwk'}).x
  const raw = Buffer.from(active,'base64url')
  return {privateKey, publicKey, active:raw.toString('base64'), id:digest(raw).slice(0,16)}
}

export function makeFeed(info, platform, bytes, key) {
  const {version,build,channel} = info
  // Invar's Windows host derives the trial build from the local ZIP basename.
  const suffix = platform === 'windows-x64' ? '-build'+String(build).padStart(2,'0') : ''
  const file = 'Offlook-'+version+'-'+platform+suffix+'.zip'
  const sha256 = digest(bytes)
  const size = bytes.length
  const payload = Buffer.from(JSON.stringify({kind:'desktop',version,build,channel,file,sha256,size}))
  const signature = sign(null,payload,key.privateKey)
  if (!verify(null,payload,key.publicKey,signature)) throw Error('Invalid release signature')
  return {version,versionCode:build,channel,file:'releases/'+version+'/'+file,sha256,size,
    signed:{key:key.id,release:payload.toString('base64'),signature:signature.toString('base64')}}
}

const inspectZip = `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    names = z.namelist()
    wanted = sys.argv[2:]
    for target in wanted:
        if names.count(target) != 1 or sum(n.lower()==target.lower() for n in names)!=1:
            sys.exit("Missing or duplicate " + target)
    meta = z.infolist()[names.index(wanted[0])]
    if meta.file_size > 16384 or z.testzip() is not None:
        sys.exit("Invalid archive")
    sys.stdout.buffer.write(z.read(meta))
`

function checkArchive(file,platform,info,key) {
  const required = platform === 'macos-arm64'
    ? ['Resources/build.json','MacOS/OfflookDesktop','MacOS/offlook-updater','MacOS/offlook'].map(p=>'Offlook.app/Contents/'+p)
    : ['resources/build.json','offlook.exe','offlook-cli.exe','offlook-updater.exe']
  const meta = JSON.parse(execFileSync('python3',['-I','-c',inspectZip,file,...required],{env:{PATH:process.env.PATH}}))
  for (const name of ['version','build','buildSha','channel','feedBase']) {
    if (meta[name] !== info[name]) throw Error(file+' has wrong '+name)
  }
  const {active,next} = meta.updateKeys || {}
  if (!active || !validKey(active) || (next && !validKey(next)) || ![active,next].includes(key.active)) {
    throw Error(file+' does not pin the release key')
  }
}

export function r2(env) {
  const {CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token} = env
  const bucket = env.OFFLOOK_RELEASES_BUCKET || 'offlook-releases'
  if (!account || !token || !/^[a-z0-9-]+$/.test(bucket)) throw Error('Invalid R2 configuration')
  return {
    async get(name) {
      const url = 'https://api.cloudflare.com/client/v4/accounts/'+account+'/r2/buckets/'+bucket+'/objects/'+name
      const response = await fetch(url,{headers:{Authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(30000)})
      if (response.status === 404) return null
      if (!response.ok) throw Error('R2 read failed: '+response.status)
      if (name.endsWith('.json')) return response.json()
      await response.body.cancel()
      return true
    },
    put(name,file) {
      const latest = name.endsWith('.json')
      execFileSync('wrangler',['r2','object','put',bucket+'/'+name,'--remote','--file',file,
        '--content-type',latest?'application/json':'application/zip',
        '--cache-control',latest?'no-cache':'public, max-age=31536000, immutable'],{
        stdio:'inherit',timeout:180000,
        env:{PATH:env.PATH,HOME:env.HOME,CLOUDFLARE_ACCOUNT_ID:account,CLOUDFLARE_API_TOKEN:token}
      })
    }
  }
}

export async function publish(env, dir, dryRun, store) {
  const info = buildInfo(env)
  const key = signingKey(env.OFFLOOK_UPDATE_SIGNING_KEY)
  if (!info.feedBase || key.active !== info.updateKeys.active) throw Error('Feed base and matching public key required')
  if (!dryRun && (new URL(info.feedBase).hostname.endsWith('.invalid') || env.OFFLOOK_TEST_NONCE)) {
    throw Error('Refusing to publish a rehearsal')
  }
  const out = join(dir,dryRun?'dry-run':'release')
  mkdirSync(out,{recursive:true})
  const archives = new Map()
  const feeds = new Map()
  for (const platform of platforms) {
    const file = join(dir,platform+'.zip')
    checkArchive(file,platform,info,key)
    const feed = makeFeed(info,platform,readFileSync(file),key)
    archives.set(feed.file.replace(/-build\d+\.zip$/,'.zip'),file)
    archives.set(feed.file,file)
    const latest = 'latest-'+platform+'.json'
    feeds.set(latest,join(out,latest))
    writeFileSync(join(out,latest),JSON.stringify(feed)+'\n')
  }
  // The release workflow serializes writers across all tags and manual runs.
  if (!dryRun) {
    store ??= r2(env)
    for (const name of feeds.keys()) {
      const previous = await store.get(name)
      if (previous !== null && (!Number.isSafeInteger(previous.versionCode) || previous.versionCode >= info.build)) {
        throw Error('Build must increase for '+name)
      }
    }
    for (const name of archives.keys()) {
      if (await store.get(name) !== null) throw Error('Immutable release already exists: '+name)
    }
    for (const [name,file] of archives) await store.put(name,file)
    for (const [name,file] of feeds) await store.put(name,file)
  }
  const summary = {dryRun,version:info.version,build:info.build,keyId:key.id,archives:[...archives.keys()],feeds:[...feeds.keys()]}
  writeFileSync(join(out,'summary.json'),JSON.stringify(summary,null,2)+'\n')
  return summary
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2]
  if (!['--dry-run','--publish'].includes(mode)) throw Error('Expected --dry-run or --publish')
  console.log(await publish(rehearsal(process.env),resolve('out/archives'),mode==='--dry-run'))
}
