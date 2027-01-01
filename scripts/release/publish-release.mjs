import {createHash, createPrivateKey, createPublicKey, sign, verify} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs'
import {resolve, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {buildInfo, validKey} from './build-info.mjs'
import {validatePE} from './sign-win.mjs'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
export const platforms = ['macos-arm64','windows-x64']

export function resolvePlatforms(raw) {
  const value = (raw || 'both').trim()
  if (value === 'both') return [...platforms]
  if (platforms.includes(value)) return [value]
  throw Error('Invalid platforms selection: ' + raw)
}

export function installerInfo(info, platform) {
  if (platform === 'macos-arm64') {
    return {input: 'macos-arm64.dmg', file: 'Offlook-' + info.version + '-macos-arm64.dmg'}
  }
  if (platform === 'windows-x64') {
    return {input: 'windows-x64-setup.exe', file: 'Offlook-Setup-' + info.version + '-windows-x64.exe'}
  }
  throw Error('Unsupported platform: ' + platform)
}

export function checkInstaller(file, platform) {
  const bytes = readFileSync(file)
  if (!bytes.length) throw Error('Empty installer: ' + file)
  if (platform === 'windows-x64') {
    validatePE(file)
    return bytes
  }
  if (platform === 'macos-arm64') {
    if (bytes.length < 512 || bytes.subarray(bytes.length - 512, bytes.length - 508).toString('ascii') !== 'koly') {
      throw Error('Invalid UDIF DMG trailer: ' + file)
    }
    return bytes
  }
  throw Error('Unsupported platform: ' + platform)
}

export function buildReleaseNotes(info, selected) {
  const lines = ['## Downloads', '']
  if (selected.includes('macos-arm64')) {
    lines.push('- **macOS (Apple Silicon)**: `Offlook-' + info.version + '-macos-arm64.dmg` — open the disk image and drag Offlook to Applications.')
  }
  if (selected.includes('windows-x64')) {
    lines.push('- **Windows (x64)**: `Offlook-Setup-' + info.version + '-windows-x64.exe` — per-user installer (no administrator privileges required).')
  }
  lines.push('', 'Signed `.zip` archives are used by the built-in auto-updater. Checksums for all installers and update archives are in `SHA256SUMS.txt`.')
  return lines.join('\n')
}

// Only rehearsal packages use the per-run public nonce. It never protects a real feed.
export function rehearsal(env) {
  if (env.PUBLISH === 'true' || !/^[a-f0-9]{64}$/.test(env.OFFLOOK_TEST_NONCE || '')) {
    throw Error('Dry run requires a fresh rehearsal nonce')
  }
  const seed = createHash('sha256').update('offlook-dry-run:'+env.OFFLOOK_TEST_NONCE).digest('base64')
  return {GITHUB_SHA:env.GITHUB_SHA, OFFLOOK_VERSION:env.OFFLOOK_VERSION, OFFLOOK_BUILD_NUMBER:env.OFFLOOK_BUILD_NUMBER,
    OFFLOOK_PLATFORMS:env.OFFLOOK_PLATFORMS || 'both',
    OFFLOOK_UPDATE_SIGNING_KEY:seed, OFFLOOK_UPDATE_PUBLIC_KEY:signingKey(seed).active,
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
  return {version,versionCode:build,channel,file,sha256,size,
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
  if (!active || !validKey(active) || (next && !validKey(next)) || active !== key.active || next !== info.updateKeys.next) {
    throw Error(file+' does not pin the release key')
  }
}

// Only this client receives the job token. No signing key is passed to gh.
function github(env) {
  const repo = 'AFK-surf/offlook'
  if (!env.GH_TOKEN) throw Error('GitHub token required')
  const gh = (...args) => execFileSync('gh',['release',...args,'--repo',repo],{
    timeout:180000, stdio:'inherit',env:{PATH:env.PATH, HOME:env.HOME, GH_TOKEN:env.GH_TOKEN}
  })
  return {
    async get(path, asset=false) {
      const response = await fetch('https://api.github.com/repos/'+repo+'/'+path,{
        headers:{Authorization:'Bearer '+env.GH_TOKEN, Accept:asset?'application/octet-stream':'application/vnd.github+json'},
        signal:AbortSignal.timeout(30000)
      })
      if (!asset && response.status === 404) return null
      if (!response.ok) throw Error('GitHub read failed: '+response.status)
      return response.json()
    },
    gh
  }
}

// The by-tag endpoint omits unpublished drafts. Older drafts may be past page one.
async function listedRelease(client,tag) {
  for (let page=1; ; page++) {
    const releases = await client.get('releases?per_page=100'+(page===1?'':'&page='+page))
    const match = releases.find(r=>r.tag_name===tag)
    if (match || releases.length<100) return match
  }
}

async function publishDraft(client,info,out,installers,archives,feeds,selected) {
  const tag = 'v'+info.version
  if (await client.get('releases/tags/'+tag) || await listedRelease(client,tag)) {
    throw Error('Release or draft already exists: '+tag)
  }
  const ref = await client.get('git/ref/tags/'+tag)
  if (ref && (await client.get('commits/'+tag))?.sha !== info.buildSha) throw Error('Tag points to another commit')
  const latest = await client.get('releases/latest')
  if (latest) {
    for (const name of feeds) {
      const asset = latest.assets.find(a=>a.name===name)
      if (!asset) continue
      const previous = await client.get('releases/assets/'+asset.id,true)
      if (!Number.isSafeInteger(previous.versionCode) || previous.versionCode < 1 || previous.versionCode >= info.build) {
        throw Error('Build must increase for '+name)
      }
    }
  }
  const files = names => names.map(name=>join(out,name))
  const notes = buildReleaseNotes(info, selected)
  client.gh('create',tag,'--draft','--target',info.buildSha,'--title','Offlook '+info.version,'--notes',notes)
  try {
    client.gh('upload',tag,...files([...installers,...archives,'SHA256SUMS.txt']))
    client.gh('upload',tag,...files(feeds))
    client.gh('edit',tag,'--draft=false','--latest')
  } catch (err) {
    // An edit can succeed on GitHub even when the response times out.
    try {
      if ((await listedRelease(client,tag))?.draft) client.gh('delete',tag,'--yes')
    } catch {
      console.warn('Could not clean up draft '+tag)
    }
    throw err
  }
}

export async function publish(env, dir, dryRun, client) {
  if (dryRun) env = rehearsal(env)
  else if (env.PUBLISH !== 'true' || env.OFFLOOK_TEST_NONCE) throw Error('Explicit production publishing required')
  const selected = resolvePlatforms(env.OFFLOOK_PLATFORMS)
  const info = buildInfo(env)
  const key = signingKey(env.OFFLOOK_UPDATE_SIGNING_KEY)
  if (!info.feedBase || key.active !== info.updateKeys.active) throw Error('Feed base and matching public key required')
  const out = join(dir,dryRun?'dry-run':'release')
  mkdirSync(out,{recursive:true})
  const installers = [], archives = [], feeds = [], sums = []
  for (const platform of selected) {
    const file = join(dir,platform+'.zip')
    checkArchive(file,platform,info,key)
    const inst = installerInfo(info, platform)
    const instBytes = checkInstaller(join(dir, inst.input), platform)
    const bytes = readFileSync(file)
    const feed = makeFeed(info,platform,bytes,key)
    const latest = 'latest-'+platform+'.json'
    if (!dryRun) {
      writeFileSync(join(out,inst.file),instBytes)
      writeFileSync(join(out,feed.file),bytes)
    }
    writeFileSync(join(out,latest),JSON.stringify(feed)+'\n')
    installers.push(inst.file)
    archives.push(feed.file)
    feeds.push(latest)
    sums.push(digest(instBytes)+'  '+inst.file)
    sums.push(feed.sha256+'  '+feed.file)
  }
  writeFileSync(join(out,'SHA256SUMS.txt'),sums.join('\n')+'\n')
  if (!dryRun) await publishDraft(client ?? github(env), info,out,installers,archives,feeds,selected)
  const summary = {dryRun,version:info.version,build:info.build,platforms:selected,keyId:key.id,installers,archives,feeds}
  writeFileSync(join(out,'summary.json'),JSON.stringify(summary,null,2)+'\n')
  return summary
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2]
  if (!['--dry-run','--publish'].includes(mode)) throw Error('Expected --dry-run or --publish')
  console.log(await publish(process.env,resolve('out/archives'),mode==='--dry-run'))
}
