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

export const MSIX_PACKAGE_NAME = 'surf.afk.offlook'
export const APPINSTALLER_FILE = 'Offlook.appinstaller'

export function msixVersion(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw Error('Invalid semantic version for MSIX: ' + version)
  }
  const parts = version.split('.').map(Number)
  if (parts.some(n => n < 0 || n > 65535)) {
    throw Error('MSIX version component exceeds 65535: ' + version)
  }
  return parts.join('.') + '.0'
}

const escapeXmlAttr = value => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;')

const inspectMsixScript = `
import json, sys, xml.etree.ElementTree as ET, zipfile
path, expected_ver, require_signed = sys.argv[1], sys.argv[2], sys.argv[3] == '1'
with zipfile.ZipFile(path) as z:
    if z.testzip() is not None:
        sys.exit('Corrupt MSIX archive')
    names = z.namelist()
    norm = [n.replace('\\\\', '/').lower() for n in names]
    if len(set(norm)) != len(norm):
        sys.exit('Duplicate case-insensitive entry in MSIX archive')
    for req in ('appxmanifest.xml', 'offlook.exe', 'offlook-cli.exe', 'resources.pri'):
        if norm.count(req) != 1:
            sys.exit('Missing or duplicate MSIX entry: ' + req)
    for bad in ('resources/build.json', 'offlook-updater.exe'):
        if bad in norm:
            sys.exit('Forbidden MSIX entry: ' + bad)
    if require_signed:
        if norm.count('appxsignature.p7x') != 1:
            sys.exit('Unsigned MSIX missing AppxSignature.p7x')
        sig_bytes = z.read(z.infolist()[norm.index('appxsignature.p7x')])
        if len(sig_bytes) <= 4 or not sig_bytes.startswith(b'PKCX'):
            sys.exit('Invalid AppxSignature.p7x header')
    m_idx = norm.index('appxmanifest.xml')
    info = z.infolist()[m_idx]
    if info.file_size > 65536:
        sys.exit('Oversized AppxManifest.xml')
    root = ET.fromstring(z.read(info))
ns_uri = 'http://schemas.microsoft.com/appx/manifest/foundation/windows10'
if root.tag != '{' + ns_uri + '}Package':
    sys.exit('Unexpected AppxManifest root tag: ' + root.tag)
ident = root.find('{' + ns_uri + '}Identity')
if ident is None:
    sys.exit('Missing Identity in AppxManifest.xml')
name = ident.attrib.get('Name', '')
pub = ident.attrib.get('Publisher', '')
ver = ident.attrib.get('Version', '')
arch = ident.attrib.get('ProcessorArchitecture', '')
if name != 'surf.afk.offlook':
    sys.exit('Unexpected MSIX Identity Name: ' + name)
if ver != expected_ver:
    sys.exit('Unexpected MSIX Identity Version: ' + ver)
if arch != 'x64':
    sys.exit('Unexpected MSIX ProcessorArchitecture: ' + arch)
if not pub.strip():
    sys.exit('Empty MSIX Identity Publisher')
print(json.dumps({'name': name, 'publisher': pub, 'version': ver, 'architecture': arch}))
`

export function inspectMsix(file, expectedVersion, requireSigned = false) {
  const expectedVer = msixVersion(expectedVersion)
  const raw = execFileSync(
    'python3',
    ['-I', '-c', inspectMsixScript, file, expectedVer, requireSigned ? '1' : '0'],
    {env: {PATH: process.env.PATH}, encoding: 'utf8'}
  )
  return JSON.parse(raw)
}

function appInstallerUrls(feedBase, version, msixFile) {
  const base = (feedBase || '').replace(/\/+$/, '')
  if (!/^https:\/\//i.test(base)) throw Error('Expected HTTPS feed base for AppInstaller')
  const uri = base + '/' + APPINSTALLER_FILE
  const packageUri = base.endsWith('/releases/latest/download')
    ? base.replace(/\/releases\/latest\/download$/, '/releases/download/v' + version) + '/' + msixFile
    : base + '/' + msixFile
  return {uri, packageUri}
}

export function makeAppInstaller(info, msixMeta, msixFile) {
  if (!msixMeta || msixMeta.name !== MSIX_PACKAGE_NAME || !msixMeta.publisher || !msixMeta.version) {
    throw Error('Invalid MSIX metadata for AppInstaller')
  }
  const {uri: appInstallerUri, packageUri} = appInstallerUrls(info.feedBase, info.version, msixFile)
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<AppInstaller',
    '  xmlns="http://schemas.microsoft.com/appx/appinstaller/2018"',
    '  Version="' + escapeXmlAttr(msixMeta.version) + '"',
    '  Uri="' + escapeXmlAttr(appInstallerUri) + '">',
    '  <MainPackage',
    '    Name="' + escapeXmlAttr(msixMeta.name) + '"',
    '    Publisher="' + escapeXmlAttr(msixMeta.publisher) + '"',
    '    Version="' + escapeXmlAttr(msixMeta.version) + '"',
    '    ProcessorArchitecture="' + escapeXmlAttr(msixMeta.architecture || 'x64') + '"',
    '    Uri="' + escapeXmlAttr(packageUri) + '" />',
    '  <UpdateSettings>',
    '    <OnLaunch HoursBetweenUpdateChecks="0" ShowPrompt="false" UpdateBlocksActivation="false" />',
    '    <AutomaticBackgroundTask />',
    '  </UpdateSettings>',
    '</AppInstaller>',
    ''
  ].join('\n')
}

const validateAppInstallerScript = `
import json, re, sys, xml.etree.ElementTree as ET
expected_uri, expected_pkg_uri, expected_ver = sys.argv[1], sys.argv[2], sys.argv[3]
text = sys.stdin.read()
if len(text) > 65536:
    sys.exit('Oversized AppInstaller XML')
root = ET.fromstring(text)
ns = 'http://schemas.microsoft.com/appx/appinstaller/2018'
if root.tag != '{' + ns + '}AppInstaller':
    sys.exit('Unexpected AppInstaller root tag: ' + root.tag)
allowed_root_children = {'{' + ns + '}MainPackage', '{' + ns + '}UpdateSettings'}
allowed_update_children = {'{' + ns + '}OnLaunch', '{' + ns + '}AutomaticBackgroundTask'}
main_packages = []
update_settings = []
for child in list(root):
    if child.tag not in allowed_root_children:
        sys.exit('Forbidden AppInstaller child element: ' + child.tag)
    if child.tag == '{' + ns + '}MainPackage':
        main_packages.append(child)
    elif child.tag == '{' + ns + '}UpdateSettings':
        update_settings.append(child)
        for sub in list(child):
            if sub.tag not in allowed_update_children:
                sys.exit('Forbidden UpdateSettings child element: ' + sub.tag)
if len(main_packages) != 1 or len(update_settings) > 1:
    sys.exit('AppInstaller must contain exactly one MainPackage and at most one UpdateSettings')
ver_re = re.compile(r'^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)$')
def valid_ver(v):
    if not ver_re.match(v): return False
    return all(0 <= int(p) <= 65535 for p in v.split('.'))
uri = root.attrib.get('Uri', '')
ver = root.attrib.get('Version', '')
if not valid_ver(ver) or not uri.startswith('https://'):
    sys.exit('Invalid AppInstaller root Uri or Version')
mp = main_packages[0]
name = mp.attrib.get('Name', '')
pub = mp.attrib.get('Publisher', '')
mp_ver = mp.attrib.get('Version', '')
arch = mp.attrib.get('ProcessorArchitecture', '')
mp_uri = mp.attrib.get('Uri', '')
if name != 'surf.afk.offlook' or not pub.strip() or mp_ver != ver or arch != 'x64':
    sys.exit('Invalid MainPackage metadata in AppInstaller')
if not mp_uri.startswith('https://') or not mp_uri.endswith('.msix'):
    sys.exit('Invalid MainPackage Uri in AppInstaller')
if expected_uri and uri != expected_uri:
    sys.exit('AppInstaller Uri mismatch: ' + uri)
if expected_pkg_uri and mp_uri != expected_pkg_uri:
    sys.exit('AppInstaller MainPackage Uri mismatch: ' + mp_uri)
if expected_ver and ver != expected_ver:
    sys.exit('AppInstaller Version mismatch: ' + ver)
print(json.dumps({'name': name, 'publisher': pub, 'version': ver, 'architecture': arch, 'uri': uri, 'packageUri': mp_uri}))
`

export function validateAppInstallerXml(xmlText, expected = null) {
  let expectedUri = '', expectedPkgUri = '', expectedVer = ''
  if (expected) {
    expectedVer = msixVersion(expected.version)
    const expectedFile = 'Offlook-' + expected.version + '-windows-x64.msix'
    const urls = appInstallerUrls(expected.feedBase, expected.version, expectedFile)
    expectedUri = urls.uri
    expectedPkgUri = urls.packageUri
  }
  const raw = execFileSync(
    'python3',
    ['-I', '-c', validateAppInstallerScript, expectedUri, expectedPkgUri, expectedVer],
    {input: xmlText, env: {PATH: process.env.PATH}, encoding: 'utf8'}
  )
  return JSON.parse(raw)
}

export function buildReleaseNotes(info, selected, inherited = []) {
  const lines = ['## Downloads', '']
  if (selected.includes('macos-arm64')) {
    lines.push('- **macOS (Apple Silicon)**: `Offlook-' + info.version + '-macos-arm64.dmg` — open the disk image and drag Offlook to Applications.')
  }
  if (selected.includes('windows-x64')) {
    lines.push('- **Windows (x64) Setup**: `Offlook-Setup-' + info.version + '-windows-x64.exe` — per-user NSIS installer (no administrator privileges required).')
    lines.push('- **Windows (x64) MSIX**: `Offlook.appinstaller` (recommended for automatic updates) or `Offlook-' + info.version + '-windows-x64.msix` — signed direct-install MSIX package with `offlook-cli.exe` on user PATH.')
  }
  if (inherited.length) {
    lines.push('')
    for (const item of inherited) {
      lines.push('- Carried forward signed `' + item.platform + '` auto-update archive `' + item.file + '` (v' + item.version + ', build ' + item.build + ') so `/releases/latest` remains continuous.')
    }
  }
  lines.push('', 'Signed `.zip` archives are used by the built-in auto-updater. Checksums for all installers, MSIX manifests, and update archives are in `SHA256SUMS.txt`.')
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

export function publicKeyInfo(base64Raw) {
  if (!base64Raw || !validKey(base64Raw)) throw Error('Expected a 32-byte base64 Ed25519 public key')
  const raw = Buffer.from(base64Raw, 'base64')
  const publicKey = createPublicKey({
    format: 'der',
    type: 'spki',
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw])
  })
  return {publicKey, active: base64Raw, id: digest(raw).slice(0, 16)}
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

export function verifyManifestAndZip(manifest, zipBytes, platform, trustedPubkeys) {
  if (!manifest || typeof manifest !== 'object' || !manifest.signed || typeof manifest.signed !== 'object') {
    throw Error('Malformed inherited manifest for ' + platform)
  }
  const {key: keyId, release: releaseB64, signature: sigB64} = manifest.signed
  if (typeof keyId !== 'string' || typeof releaseB64 !== 'string' || typeof sigB64 !== 'string') {
    throw Error('Incomplete signature block in inherited manifest for ' + platform)
  }
  const pub = trustedPubkeys.get(keyId)
  if (!pub) throw Error('Inherited manifest for ' + platform + ' signed by untrusted key: ' + keyId)
  const payloadBuf = Buffer.from(releaseB64, 'base64')
  const sigBuf = Buffer.from(sigB64, 'base64')
  if (sigBuf.length !== 64 || !verify(null, payloadBuf, pub.publicKey, sigBuf)) {
    throw Error('Invalid Ed25519 signature on inherited manifest for ' + platform)
  }
  let signedPayload
  try {
    signedPayload = JSON.parse(payloadBuf.toString('utf8'))
  } catch {
    throw Error('Invalid JSON payload in inherited manifest for ' + platform)
  }
  const fileRe = platform === 'windows-x64'
    ? /^Offlook-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-windows-x64-build\d{2,}\.zip$/
    : /^Offlook-(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-macos-arm64\.zip$/
  if (signedPayload.kind !== 'desktop' ||
      signedPayload.channel !== 'stable' || manifest.channel !== 'stable' ||
      typeof signedPayload.version !== 'string' || manifest.version !== signedPayload.version ||
      !Number.isSafeInteger(signedPayload.build) || signedPayload.build < 1 || manifest.versionCode !== signedPayload.build ||
      typeof signedPayload.file !== 'string' || manifest.file !== signedPayload.file || !fileRe.test(signedPayload.file) ||
      typeof signedPayload.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(signedPayload.sha256) || manifest.sha256 !== signedPayload.sha256 ||
      !Number.isSafeInteger(signedPayload.size) || signedPayload.size < 1 || manifest.size !== signedPayload.size) {
    throw Error('Inherited manifest field mismatch for ' + platform)
  }
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes)
  if (buf.length !== signedPayload.size || digest(buf) !== signedPayload.sha256) {
    throw Error('Inherited archive hash or size mismatch for ' + signedPayload.file)
  }
  return signedPayload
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
  async function request(path, asset=false, timeoutMs=30000) {
    const response = await fetch('https://api.github.com/repos/'+repo+'/'+path,{
      headers:{Authorization:'Bearer '+env.GH_TOKEN, Accept:asset?'application/octet-stream':'application/vnd.github+json'},
      signal:AbortSignal.timeout(timeoutMs)
    })
    if (!asset && response.status === 404) return null
    if (!response.ok) throw Error('GitHub read failed: '+response.status)
    return response
  }
  return {
    async get(path, asset=false) {
      const response = await request(path, asset)
      return response ? response.json() : null
    },
    async getBytes(path) {
      const response = await request(path, true, 120000)
      return Buffer.from(await response.arrayBuffer())
    },
    gh
  }
}

// The by-tag endpoint omits unpublished drafts. Older drafts and releases may be past page one.
async function listAllReleases(client) {
  const all = []
  for (let page=1; ; page++) {
    const releases = await client.get('releases?per_page=100'+(page===1?'':'&page='+page))
    if (!Array.isArray(releases)) break
    all.push(...releases)
    if (releases.length < 100) break
  }
  return all
}

function findLatestPlatformFeed(liveReleases, platform) {
  const feedName = 'latest-' + platform + '.json'
  for (const rel of liveReleases) {
    const asset = (rel.assets || []).find(a => a.name === feedName)
    if (asset) return {release: rel, asset, feedName}
  }
  return null
}

function buildTrustedPubkeys(info) {
  const map = new Map()
  for (const raw of [info.updateKeys.active, info.updateKeys.next]) {
    if (!raw) continue
    const pub = publicKeyInfo(raw)
    map.set(pub.id, pub)
  }
  return map
}

async function publishDraft(client,info,out,installers,archives,feeds,sums,selected) {
  const tag = 'v'+info.version
  const allReleases = await listAllReleases(client)
  if (await client.get('releases/tags/'+tag) || allReleases.find(r=>r.tag_name===tag)) {
    throw Error('Release or draft already exists: '+tag)
  }
  const ref = await client.get('git/ref/tags/'+tag)
  if (ref && (await client.get('commits/'+tag))?.sha !== info.buildSha) throw Error('Tag points to another commit')

  const latest = await client.get('releases/latest')
  const liveReleases = []
  const seenTags = new Set()
  const addLive = rel => {
    if (!rel || rel.draft || rel.prerelease) return
    const key = rel.tag_name || String(rel.id)
    if (seenTags.has(key)) return
    seenTags.add(key)
    liveReleases.push(rel)
  }
  addLive(latest)
  for (const rel of allReleases) addLive(rel)

  // Enforce strictly increasing versionCode against each selected platform's most recent published feed across all pages.
  for (const platform of selected) {
    const found = findLatestPlatformFeed(liveReleases, platform)
    if (!found) continue
    const previous = await client.get('releases/assets/'+found.asset.id, true)
    if (!Number.isSafeInteger(previous?.versionCode) || previous.versionCode < 1 || previous.versionCode >= info.build) {
      throw Error('Build must increase for '+found.feedName)
    }
  }

  // Carry forward verified auto-update archive + manifest for any unselected platform that has a live history
  // so switching --latest never breaks auto-updates for the other platform.
  const uploadArchives = [...archives]
  const uploadFeeds = [...feeds]
  const uploadSums = [...sums]
  const inherited = []
  const unselected = platforms.filter(p => !selected.includes(p))
  if (unselected.length) {
    const trustedPubkeys = buildTrustedPubkeys(info)
    for (const other of unselected) {
      const found = findLatestPlatformFeed(liveReleases, other)
      if (!found) continue
      const prevManifest = await client.get('releases/assets/'+found.asset.id, true)
      if (!prevManifest || typeof prevManifest.file !== 'string') {
        throw Error('Malformed inherited manifest for '+other)
      }
      const zipAsset = (found.release.assets || []).find(a => a.name === prevManifest.file)
      if (!zipAsset) throw Error('Inherited release missing archive asset: '+prevManifest.file)
      const zipBytes = client.getBytes
        ? await client.getBytes('releases/assets/'+zipAsset.id)
        : await client.get('releases/assets/'+zipAsset.id, true)
      const verified = verifyManifestAndZip(prevManifest, zipBytes, other, trustedPubkeys)
      if (uploadArchives.includes(verified.file) || installers.includes(verified.file)) {
        throw Error('Inherited archive collides with release asset: '+verified.file)
      }
      writeFileSync(join(out, verified.file), Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes))
      writeFileSync(join(out, found.feedName), JSON.stringify(prevManifest)+'\n')
      uploadArchives.push(verified.file)
      uploadFeeds.push(found.feedName)
      uploadSums.push(verified.sha256+'  '+verified.file)
      inherited.push({platform: other, version: verified.version, build: verified.build, file: verified.file})
      if (other === 'windows-x64') {
        const appInstAsset = (found.release.assets || []).find(a => a.name === APPINSTALLER_FILE)
        if (appInstAsset) {
          const rawAppInst = client.getBytes
            ? await client.getBytes('releases/assets/'+appInstAsset.id)
            : await client.get('releases/assets/'+appInstAsset.id, true)
          const appInstBuf = Buffer.isBuffer(rawAppInst) ? rawAppInst : Buffer.from(rawAppInst)
          validateAppInstallerXml(appInstBuf.toString('utf8'), {feedBase: info.feedBase, version: verified.version})
          writeFileSync(join(out, APPINSTALLER_FILE), appInstBuf)
          uploadFeeds.push(APPINSTALLER_FILE)
          uploadSums.push(digest(appInstBuf)+'  '+APPINSTALLER_FILE)
        }
      }
    }
  }

  writeFileSync(join(out,'SHA256SUMS.txt'),uploadSums.join('\n')+'\n')

  const files = names => names.map(name=>join(out,name))
  const notes = buildReleaseNotes(info, selected, inherited)
  client.gh('create',tag,'--draft','--target',info.buildSha,'--title','Offlook '+info.version,'--notes',notes)
  try {
    client.gh('upload',tag,...files([...installers,...uploadArchives,'SHA256SUMS.txt']))
    client.gh('upload',tag,...files(uploadFeeds))
    client.gh('edit',tag,'--draft=false','--latest')
  } catch (err) {
    // An edit can succeed on GitHub even when the response times out.
    try {
      const refreshed = await listAllReleases(client)
      if (refreshed.find(r=>r.tag_name===tag)?.draft) client.gh('delete',tag,'--yes')
    } catch {
      console.warn('Could not clean up draft '+tag)
    }
    throw err
  }
  return {archives: uploadArchives, feeds: uploadFeeds, inherited}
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
    if (platform === 'windows-x64') {
      const msixInput = join(dir, 'windows-x64.msix')
      const msixFile = 'Offlook-' + info.version + '-windows-x64.msix'
      const msixMeta = inspectMsix(msixInput, info.version, !dryRun)
      const msixBytes = readFileSync(msixInput)
      const appInstallerBytes = Buffer.from(makeAppInstaller(info, msixMeta, msixFile), 'utf8')
      if (!dryRun) {
        writeFileSync(join(out, msixFile), msixBytes)
      }
      writeFileSync(join(out, APPINSTALLER_FILE), appInstallerBytes)
      installers.push(msixFile)
      feeds.push(APPINSTALLER_FILE)
      sums.push(digest(msixBytes) + '  ' + msixFile)
      sums.push(digest(appInstallerBytes) + '  ' + APPINSTALLER_FILE)
    }
  }
  writeFileSync(join(out,'SHA256SUMS.txt'),sums.join('\n')+'\n')
  let published = {archives, feeds, inherited: []}
  if (!dryRun) published = await publishDraft(client ?? github(env), info,out,installers,archives,feeds,sums,selected)
  const summary = {
    dryRun, version:info.version, build:info.build, platforms:selected, keyId:key.id,
    installers, archives:published.archives, feeds:published.feeds, inherited:published.inherited
  }
  writeFileSync(join(out,'summary.json'),JSON.stringify(summary,null,2)+'\n')
  return summary
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2]
  if (!['--dry-run','--publish'].includes(mode)) throw Error('Expected --dry-run or --publish')
  console.log(await publish(process.env,resolve('out/archives'),mode==='--dry-run'))
}
