import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomBytes,verify} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {buildInfo} from './build-info.mjs'
import {publish,signingKey,makeFeed,platforms,rehearsal,resolvePlatforms,buildReleaseNotes,msixVersion,inspectMsix,makeAppInstaller,validateAppInstallerXml} from './publish-release.mjs'

function dummyPE32() {
  const buf = Buffer.alloc(256)
  buf.write('MZ')
  buf.writeUInt32LE(64, 60)
  buf.write('PE', 64)
  buf.writeUInt16LE(0x10b, 88)
  return buf
}

function dummyDmg() {
  const buf = Buffer.alloc(1024)
  buf.write('offlook-dmg-fixture', 0, 'ascii')
  buf.write('koly', buf.length - 512, 'ascii')
  return buf
}

function dummyMsix(outPath, version, signed, opts = {}) {
  const publisher = opts.publisher ?? 'CN=Open Source Developer Peng Xiao, O=Open Source Developer, L=Singapore, C=SG'
  const name = opts.name ?? 'surf.afk.offlook'
  const arch = opts.arch ?? 'x64'
  const ver = opts.versionOverride ?? msixVersion(version)
  const rootTag = opts.rootTag ?? 'Package'
  const manifest = `<?xml version="1.0" encoding="utf-8"?>
<${rootTag} xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10">
  <Identity Name="${name}" Publisher="${publisher}" Version="${ver}" ProcessorArchitecture="${arch}" />
</${rootTag}>`
  const sigHeader = opts.sigHeader ?? 'PKCX-signed-payload'
  execFileSync('python3',['-I','-c',`
import sys, zipfile
out, manifest, signed, sig_header, extras = sys.argv[1], sys.argv[2], sys.argv[3] == '1', sys.argv[4], sys.argv[5:]
with zipfile.ZipFile(out,'w') as z:
    z.writestr('AppxManifest.xml', manifest)
    z.writestr('offlook.exe', b'MZ')
    z.writestr('offlook-cli.exe', b'MZ')
    z.writestr('resources.pri', b'PRI')
    if signed:
        z.writestr('AppxSignature.p7x', sig_header.encode('ascii'))
    for extra in extras:
        z.writestr(extra, b'x')
`,outPath,manifest,signed ? '1' : '0',sigHeader,...(opts.extras || [])])
}

function fixture(t,patch={},dryRun=false,selected='both') {
  const dir = mkdtempSync(join(tmpdir(),'offlook-'))
  t.after(()=>rmSync(dir,{recursive:true}))
  const nonce = randomBytes(32).toString('hex')
  const seed = dryRun ? rehearsal({OFFLOOK_TEST_NONCE:nonce}).OFFLOOK_UPDATE_SIGNING_KEY : randomBytes(32).toString('base64')
  const key = signingKey(seed)
  const env = {GITHUB_SHA:'a'.repeat(40),PUBLISH:String(!dryRun),OFFLOOK_TEST_NONCE:dryRun ? nonce : '',
    OFFLOOK_PLATFORMS:selected,
    OFFLOOK_FEED_BASE:dryRun ? 'https://offlook.invalid' : 'https://example.com/',
    OFFLOOK_UPDATE_SIGNING_KEY:seed,OFFLOOK_UPDATE_PUBLIC_KEY:key.active}
  const activePlatforms = resolvePlatforms(selected)
  if (activePlatforms.includes('macos-arm64')) {
    execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]+'/macos-arm64.zip','w') as z:
    for p in ['MacOS/OfflookDesktop','MacOS/offlook','MacOS/offlook-updater','Resources/build.json']:
        z.writestr('Offlook.app/Contents/'+p,sys.argv[2])
`,dir,JSON.stringify(buildInfo(env))])
    writeFileSync(join(dir,'macos-arm64.dmg'),dummyDmg())
  }
  if (activePlatforms.includes('windows-x64')) {
    execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]+'/windows-x64.zip','w') as z:
    for p in ['offlook.exe','offlook-cli.exe','offlook-updater.exe','resources/build.json']:
        z.writestr(p,sys.argv[2])
`,dir,JSON.stringify({...buildInfo(env),...patch})])
    writeFileSync(join(dir,'windows-x64-setup.exe'),dummyPE32())
    dummyMsix(join(dir,'windows-x64.msix'),buildInfo(env).version,!dryRun)
  }
  return {dir,key,env}
}

test('dry run signs both complete ZIPs and checksums both installers without GitHub access',async t=>{
  const {env,dir,key} = fixture(t,{},true)
  const summary = await publish(env,dir,true,{get:assert.fail,gh:assert.fail})
  assert.ok(summary.dryRun)
  assert.deepEqual(summary.platforms,platforms)
  assert.deepEqual(summary.installers,['Offlook-0.2.0-macos-arm64.dmg','Offlook-Setup-0.2.0-windows-x64.exe','Offlook-0.2.0-windows-x64.msix'])
  const sums = readFileSync(join(dir,'dry-run','SHA256SUMS.txt'),'utf8')
  const macDmgHash = createHash('sha256').update(readFileSync(join(dir,'macos-arm64.dmg'))).digest('hex')
  const winExeHash = createHash('sha256').update(readFileSync(join(dir,'windows-x64-setup.exe'))).digest('hex')
  const winMsixHash = createHash('sha256').update(readFileSync(join(dir,'windows-x64.msix'))).digest('hex')
  const appInstBytes = readFileSync(join(dir,'dry-run','Offlook.appinstaller'))
  const appInstHash = createHash('sha256').update(appInstBytes).digest('hex')
  assert.ok(sums.includes(macDmgHash+'  Offlook-0.2.0-macos-arm64.dmg\n'))
  assert.ok(sums.includes(winExeHash+'  Offlook-Setup-0.2.0-windows-x64.exe\n'))
  assert.ok(sums.includes(winMsixHash+'  Offlook-0.2.0-windows-x64.msix\n'))
  assert.ok(sums.includes(appInstHash+'  Offlook.appinstaller\n'))
  validateAppInstallerXml(appInstBytes.toString('utf8'))
  for (const platform of platforms) {
    const latest = JSON.parse(readFileSync(join(dir,'dry-run','latest-'+platform+'.json')))
    const {release,signature} = latest.signed
    const data = Buffer.from(release,'base64')
    assert.ok(verify(null,data,key.publicKey,Buffer.from(signature,'base64')))
    assert.equal(latest.file,JSON.parse(data).file)
    // Auto-updater feeds MUST keep pointing to the ZIP update archives.
    assert.equal(latest.file,platform==='macos-arm64'?'Offlook-0.2.0-macos-arm64.zip':'Offlook-0.2.0-windows-x64-build200.zip')
    assert.equal(latest.versionCode,200)
    assert.ok(sums.includes(latest.sha256+'  '+latest.file+'\n'))
  }
})

test('single-platform releases publish only the chosen platform installer, update ZIP, and feed',async t=>{
  assert.throws(()=>resolvePlatforms('linux-x64'),/Invalid platforms/)
  for (const target of ['windows-x64','macos-arm64']) {
    const {env,dir} = fixture(t,{},false,target)
    const calls = []
    const client = {
      get:path=>path==='releases?per_page=100' ? [] : null,
      gh:(...args)=>calls.push(args)
    }
    const summary = await publish(env,dir,false,client)
    assert.deepEqual(summary.platforms,[target])
    const expectedInstallers = target==='windows-x64'
      ? ['Offlook-Setup-0.2.0-windows-x64.exe','Offlook-0.2.0-windows-x64.msix']
      : ['Offlook-0.2.0-macos-arm64.dmg']
    const expectedZip = target==='windows-x64' ? 'Offlook-0.2.0-windows-x64-build200.zip' : 'Offlook-0.2.0-macos-arm64.zip'
    const expectedFeeds = target==='windows-x64'
      ? ['latest-windows-x64.json','Offlook.appinstaller']
      : ['latest-macos-arm64.json']
    assert.deepEqual(summary.installers,expectedInstallers)
    assert.deepEqual(summary.archives,[expectedZip])
    assert.deepEqual(summary.feeds,expectedFeeds)
    const notesIdx = calls[0].indexOf('--notes') + 1
    assert.ok(calls[0][notesIdx].includes(expectedInstallers[0]))
    assert.equal(calls[0][notesIdx].includes(target==='windows-x64'?'.dmg':'Setup-'),false)
    const sums = readFileSync(join(dir,'release','SHA256SUMS.txt'),'utf8').trim().split('\n')
    assert.equal(sums.length,target==='windows-x64' ? 4 : 2)
    assert.ok(sums[0].endsWith('  '+expectedInstallers[0]))
    assert.ok(sums[1].endsWith('  '+expectedZip))
  }
})

test('single-platform release inherits verified other-platform auto-update archive and blocks cross-page downgrades',async t=>{
  // Step 1: Historical v0.2.0 (both platforms, build 210) already live.
  const win211 = fixture(t,{},false,'windows-x64')
  win211.env.OFFLOOK_VERSION = '0.2.1'
  win211.env.OFFLOOK_BUILD_NUMBER = '211'
  // Rebuild windows-x64.zip metadata to match 0.2.1 / build 211.
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]+'/windows-x64.zip','w') as z:
    for p in ['offlook.exe','offlook-cli.exe','offlook-updater.exe','resources/build.json']:
        z.writestr(p,sys.argv[2])
`,win211.dir,JSON.stringify(buildInfo(win211.env))])
  dummyMsix(join(win211.dir,'windows-x64.msix'),'0.2.1',true)

  const prevMacZip = Buffer.from('signed-macos-zip-v020-build-210')
  const prevWinZip = Buffer.from('signed-windows-zip-v020-build-210')
  const prevMacFeed = makeFeed({version:'0.2.0',build:210,channel:'stable'},'macos-arm64',prevMacZip,win211.key)
  const prevWinFeed = makeFeed({version:'0.2.0',build:210,channel:'stable'},'windows-x64',prevWinZip,win211.key)

  const v020Release = {
    id: 10, tag_name: 'v0.2.0', draft: false, prerelease: false,
    assets: [
      {id: 101, name: 'latest-macos-arm64.json'},
      {id: 102, name: prevMacFeed.file},
      {id: 103, name: 'latest-windows-x64.json'},
      {id: 104, name: prevWinFeed.file},
    ]
  }
  const calls = []
  const client211 = {
    get: path => {
      if (path === 'releases?per_page=100') return [v020Release]
      if (path === 'releases/latest') return v020Release
      if (path === 'releases/assets/101') return prevMacFeed
      if (path === 'releases/assets/103') return prevWinFeed
      return null
    },
    getBytes: path => {
      if (path === 'releases/assets/102') return prevMacZip
      throw Error('unexpected binary fetch: ' + path)
    },
    gh: (...args) => calls.push(args)
  }

  const summary = await publish(win211.env, win211.dir, false, client211)
  assert.deepEqual(summary.platforms, ['windows-x64'])
  assert.deepEqual(summary.installers, ['Offlook-Setup-0.2.1-windows-x64.exe', 'Offlook-0.2.1-windows-x64.msix'])
  assert.deepEqual(summary.archives, ['Offlook-0.2.1-windows-x64-build211.zip', 'Offlook-0.2.0-macos-arm64.zip'])
  assert.deepEqual(summary.feeds, ['latest-windows-x64.json', 'Offlook.appinstaller', 'latest-macos-arm64.json'])
  assert.deepEqual(summary.inherited, [{platform:'macos-arm64', version:'0.2.0', build:210, file:'Offlook-0.2.0-macos-arm64.zip'}])
  assert.deepEqual(readFileSync(join(win211.dir,'release','Offlook-0.2.0-macos-arm64.zip')), prevMacZip)
  const sums = readFileSync(join(win211.dir,'release','SHA256SUMS.txt'),'utf8')
  assert.ok(sums.includes(prevMacFeed.sha256 + '  Offlook-0.2.0-macos-arm64.zip\n'))
  assert.ok(calls[1].some(arg => arg.endsWith('Offlook-0.2.0-macos-arm64.zip')))
  assert.ok(calls[2].some(arg => arg.endsWith('latest-macos-arm64.json')))

  // Step 2: Subsequent macOS-only release with lower build=205 must be rejected even if previous macOS feed is on page 2.
  const mac205 = fixture(t,{},false,'macos-arm64')
  mac205.env.OFFLOOK_VERSION = '0.2.2'
  mac205.env.OFFLOOK_BUILD_NUMBER = '205'
  mac205.env.OFFLOOK_UPDATE_SIGNING_KEY = win211.env.OFFLOOK_UPDATE_SIGNING_KEY
  mac205.env.OFFLOOK_UPDATE_PUBLIC_KEY = win211.env.OFFLOOK_UPDATE_PUBLIC_KEY
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]+'/macos-arm64.zip','w') as z:
    for p in ['MacOS/OfflookDesktop','MacOS/offlook','MacOS/offlook-updater','Resources/build.json']:
        z.writestr('Offlook.app/Contents/'+p,sys.argv[2])
`,mac205.dir,JSON.stringify(buildInfo(mac205.env))])

  const winOnlyLatest = {id: 11, tag_name: 'v0.2.1', draft: false, prerelease: false, assets: [{id: 111, name: 'latest-windows-x64.json'}]}
  const filler = Array.from({length: 99}, (_, i) => ({id: 1000 + i, tag_name: 'v0.0.' + i, draft: false, prerelease: false, assets: []}))
  const client205 = {
    get: path => {
      if (path === 'releases/latest') return winOnlyLatest
      if (path === 'releases?per_page=100') return [winOnlyLatest, ...filler]
      if (path === 'releases?per_page=100&page=2') return [v020Release]
      if (path === 'releases/assets/101') return prevMacFeed
      return null
    },
    getBytes: assert.fail,
    gh: assert.fail
  }
  await assert.rejects(publish(mac205.env, mac205.dir, false, client205), /Build must increase for latest-macos-arm64\.json/)
})

test('forged or corrupted inherited platform artifacts fail closed before creating any draft',async t=>{
  const win211 = fixture(t,{},false,'windows-x64')
  win211.env.OFFLOOK_VERSION = '0.2.1'
  win211.env.OFFLOOK_BUILD_NUMBER = '211'
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]+'/windows-x64.zip','w') as z:
    for p in ['offlook.exe','offlook-cli.exe','offlook-updater.exe','resources/build.json']:
        z.writestr(p,sys.argv[2])
`,win211.dir,JSON.stringify(buildInfo(win211.env))])
  dummyMsix(join(win211.dir,'windows-x64.msix'),'0.2.1',true)

  const goodZip = Buffer.from('good-macos-zip')
  const validFeed = makeFeed({version:'0.2.0',build:210,channel:'stable'},'macos-arm64',goodZip,win211.key)
  const rogueKey = signingKey(randomBytes(32).toString('base64'))
  const untrustedFeed = makeFeed({version:'0.2.0',build:210,channel:'stable'},'macos-arm64',goodZip,rogueKey)
  const tamperedSigFeed = {...validFeed, signed: {...validFeed.signed, signature: Buffer.alloc(64, 1).toString('base64')}}
  const mismatchedFieldFeed = {...validFeed, versionCode: 999}

  const cases = [
    {feed: untrustedFeed, bytes: goodZip, err: /untrusted key/},
    {feed: tamperedSigFeed, bytes: goodZip, err: /Invalid Ed25519 signature/},
    {feed: mismatchedFieldFeed, bytes: goodZip, err: /field mismatch/},
    {feed: validFeed, bytes: Buffer.from('tampered-bytes'), err: /hash or size mismatch/},
  ]
  for (const c of cases) {
    const rel = {
      id: 20, tag_name: 'v0.2.0', draft: false, prerelease: false,
      assets: [{id: 201, name: 'latest-macos-arm64.json'}, {id: 202, name: c.feed.file}]
    }
    const client = {
      get: path => {
        if (path === 'releases?per_page=100') return [rel]
        if (path === 'releases/latest') return rel
        if (path === 'releases/assets/201') return c.feed
        return null
      },
      getBytes: path => path === 'releases/assets/202' ? c.bytes : assert.fail('unexpected ' + path),
      gh: assert.fail
    }
    await assert.rejects(publish(win211.env, win211.dir, false, client), c.err)
  }
})

test('corrupt or missing installers stop publishing before any GitHub call',async t=>{
  const winCase = fixture(t,{},false,'windows-x64')
  writeFileSync(join(winCase.dir,'windows-x64-setup.exe'),'not-a-pe')
  await assert.rejects(publish(winCase.env,winCase.dir,false,{get:assert.fail,gh:assert.fail}),/Invalid PE/)

  const macCase = fixture(t,{},false,'macos-arm64')
  writeFileSync(join(macCase.dir,'macos-arm64.dmg'),Buffer.alloc(600))
  await assert.rejects(publish(macCase.env,macCase.dir,false,{get:assert.fail,gh:assert.fail}),/Invalid UDIF DMG/)
})

test('a mismatched key or stale archive stops both platforms before upload',async t=>{
  for (const patch of [{updateKeys:{active:randomBytes(32).toString('base64')}},{build:1},{feedBase:''}]) {
    const {env,dir} = fixture(t,patch)
    await assert.rejects(publish(env,dir,false,{get:assert.fail}),/does not pin|wrong/)
  }
  assert.throws(()=>buildInfo({GITHUB_SHA:'a'.repeat(40),OFFLOOK_BUILD_NUMBER:'0'}))
  assert.throws(()=>buildInfo({GITHUB_SHA:'a'.repeat(40),OFFLOOK_VERSION:'../1'}))
})

test('production defaults to GitHub Releases and rejects rehearsal URLs',t=>{
  const {env} = fixture(t)
  delete env.OFFLOOK_FEED_BASE
  assert.equal(buildInfo(env).feedBase,'https://github.com/AFK-surf/offlook/releases/latest/download')
  for (const url of ['http://example.com','https://test.invalid/','https://example.invalid./test']) {
    assert.throws(()=>buildInfo({...env,OFFLOOK_FEED_BASE:url}))
  }
  assert.equal(buildInfo({...env,PUBLISH:'false'}).feedBase,'')
})

test('published versions, mismatched tags and non-increasing builds block the entire draft',async t=>{
  const {dir,env} = fixture(t)
  const current = 'releases/tags/v0.2.0'
  const objects = {[current]:{id:1},'releases?per_page=100':[]}
  const client = {gh:assert.fail,get:path=>objects[path] ?? null}
  const attempt = () => publish(env,dir,false,client)
  await assert.rejects(attempt(),/already exists/)
  delete objects[current]
  objects['git/ref/tags/v0.2.0'] = {}
  objects['commits/v0.2.0'] = {sha:'b'.repeat(40)}
  await assert.rejects(attempt(),/another commit/)
  objects['commits/v0.2.0'].sha = env.GITHUB_SHA
  objects['releases/latest'] = {assets:platforms.map((p,id)=>({id,name:'latest-'+p+'.json'}))}
  objects['releases/assets/0'] = {versionCode:201}
  objects['releases/assets/1'] = {versionCode:200}
  await assert.rejects(attempt(),/increase for latest-macos/)
  objects['releases/assets/0'].versionCode = 199
  await assert.rejects(attempt(),/increase for latest-windows/)
  objects['releases/assets/1'] = {}
  await assert.rejects(attempt(),/increase for latest-windows/)
})

test('a same-tag draft blocks creation even when the by-tag endpoint returns 404',async t=>{
  const {dir,env} = fixture(t)
  const draft = {tag_name:'v0.2.0',draft:true}
  for (const first of [[draft],Array(100).fill({tag_name:'v0.1.0'})]) {
    const pages = {'releases?per_page=100':first,'releases?per_page=100&page=2':[draft]}
    const client = {get:path=>pages[path] ?? null,gh:assert.fail}
    await assert.rejects(publish(env,dir,false,client),/Release or draft already exists: v0\.2\.0/)
  }
})

test('only a complete draft becomes latest, including on the first release',async t=>{
  const {dir,env} = fixture(t)
  const tag = 'v0.2.0'
  const client = {}
  const run = () => publish(env,dir,false,client)
  for (const stop of [1,2,3,4,0]) {
    const calls = []
    client.get = path=>path==='releases?per_page=100' ? (calls.length ? [{tag_name:tag,draft:true}] : []) : null
    client.gh = (...args) => {
      calls.push(args)
      if (calls.length===stop) throw Error('interrupted')
    }
    if (stop) {
      await assert.rejects(run(),/interrupted/)
      assert.equal(calls.filter(([cmd])=>cmd==='edit').length,stop===4?1:0)
      if (stop===1) assert.equal(calls.length,1)
      else assert.deepEqual(calls.at(-1),['delete',tag,'--yes'])
      continue
    }
    const summary = await run()
    const files = names=>names.map(name=>join(dir,'release',name))
    assert.equal(calls.length,4)
    assert.equal(calls[0][0],'create')
    assert.ok(calls[0].includes('--draft') && calls[0].includes(env.GITHUB_SHA))
    assert.deepEqual(calls[1],['upload',tag,...files([...summary.installers,...summary.archives,'SHA256SUMS.txt'])])
    assert.deepEqual(calls[2],['upload',tag,...files(summary.feeds)])
    assert.deepEqual(calls[3],['edit',tag,'--draft=false','--latest'])
    const sums = readFileSync(join(dir,'release','SHA256SUMS.txt'),'utf8')
    for (const inst of summary.installers) {
      assert.ok(sums.includes('  '+inst+'\n'))
    }
    for (const name of summary.feeds) {
      if (name === 'Offlook.appinstaller') {
        const xml = readFileSync(join(dir,'release',name),'utf8')
        validateAppInstallerXml(xml)
        assert.ok(sums.includes(createHash('sha256').update(xml).digest('hex')+'  Offlook.appinstaller\n'))
        continue
      }
      const feed = JSON.parse(readFileSync(join(dir,'release',name)))
      assert.ok(sums.includes(feed.sha256+'  '+feed.file+'\n'))
      assert.equal(readFileSync(join(dir,'release',feed.file)).length,feed.size)
    }
  }
})

test('a lost publish response never deletes a release that is already live',async t=>{
  const {dir,env} = fixture(t)
  let published = false
  const client = {
    get:path=>path==='releases?per_page=100' ? (published ? [{tag_name:'v0.2.0',draft:false}] : []) : null,
    gh:cmd=>{
      if (cmd==='delete') published = false
      if (cmd==='edit') { published = true; throw Error('lost response') }
    }
  }
  await assert.rejects(publish(env,dir,false,client),/lost response/)
  assert.ok(published)
})

test('prepare handles platform selection, PR dry-run defaults, and strict production publishing', async t => {
  const {dir,env:production} = fixture(t)
  const out = join(dir,'plan')
  const env = {PATH:process.env.PATH,GITHUB_OUTPUT:out,GITHUB_SHA:'a'.repeat(40),
    GITHUB_REF:'refs/pull/14/merge',GITHUB_RUN_NUMBER:'7'}
  const plan = () => execFileSync(process.execPath,['scripts/release/prepare.mjs'],{env,stdio:'pipe'})

  // Pull request dry-run works without explicit version/build inputs.
  plan()
  const prOut = readFileSync(out,'utf8')
  assert.match(prOut,/version=0\.0\.0\nbuild=207\nnonce=[a-f0-9]{64}\nplatforms=both\nbuild_macos=true\nbuild_windows=true\n/)

  // Single-platform rehearsal selection.
  writeFileSync(out,'')
  env.INPUT_VERSION = '0.3.0'
  env.INPUT_BUILD = '300'
  env.INPUT_PLATFORMS = 'windows-x64'
  plan()
  assert.match(readFileSync(out,'utf8'),/platforms=windows-x64\nbuild_macos=false\nbuild_windows=true\n/)

  // Invalid platforms fail fast.
  env.INPUT_PLATFORMS = 'bsd'
  assert.throws(plan,/Invalid platforms/)
  env.INPUT_PLATFORMS = 'macos-arm64'

  // Production publishing requires explicit version, build, and matching key pair.
  env.PUBLISH='true'
  assert.throws(plan,/Production publishing/)
  env.OFFLOOK_UPDATE_PUBLIC_KEY=production.OFFLOOK_UPDATE_PUBLIC_KEY
  env.OFFLOOK_UPDATE_SIGNING_KEY=production.OFFLOOK_UPDATE_SIGNING_KEY
  writeFileSync(out,'')
  plan()
  assert.match(readFileSync(out,'utf8'),/version=0\.3\.0\nbuild=300\nnonce=\nplatforms=macos-arm64\nbuild_macos=true\nbuild_windows=false\n$/)

  // Missing version/build fails in production mode.
  env.INPUT_VERSION = ''
  assert.throws(plan,/Version and build are required/)
})

test('production requires a matched set of desktop OAuth settings', t => {
  const dir = mkdtempSync(join(tmpdir(),'offlook-oauth-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const src = join(dir,'cmd/mail_app/src')
  mkdirSync(src,{recursive:true})
  const env = {PUBLISH:'true', OFFLOOK_GOOGLE_CLIENT_ID:'123-test.apps.googleusercontent.com',
    OFFLOOK_GOOGLE_CLIENT_SECRET:'GOCSPX-'+'fixture', OFFLOOK_MICROSOFT_CLIENT_ID:'00000000-0000-0000-0000-000000000001'}
  const run = () => execFileSync(process.execPath,[join(process.cwd(),'scripts/release/configure-build.mjs')],{cwd:dir,env,stdio:'pipe'})
  run()
  const source = readFileSync(join(src,'desktop_oauth.pion'),'utf8')
  for (const key of Object.keys(env).filter(k=>k.startsWith('OFFLOOK_'))) {
    const value = env[key]
    assert.ok(source.includes('"'+value+'"'))
    env[key] = ''
    assert.throws(run,/invalid desktop OAuth/)
    env[key] = value+'"'
    assert.throws(run,/invalid desktop OAuth/)
    env[key] = value
  }
})

test('a fully configured environment still rehearses with an isolated URL and fresh key', async t => {
  const {dir,env:production} = fixture(t)
  const env = {...production, PATH:process.env.PATH, PUBLISH:'false', INPUT_VERSION:'0.3.0', INPUT_BUILD:'300',
    GITHUB_REF:'refs/heads/main', GITHUB_OUTPUT:join(dir,'plan'), GITHUB_ENV:join(dir,'output'),
    GH_TOKEN:'test', OFFLOOK_UPDATE_NEXT_PUBLIC_KEY:production.OFFLOOK_UPDATE_PUBLIC_KEY}
  const run = name => execFileSync(process.execPath,['scripts/release/'+name+'.mjs'],{env,stdio:'pipe'})
  run('prepare')
  env.OFFLOOK_TEST_NONCE = readFileSync(env.GITHUB_OUTPUT,'utf8').match(/^nonce=([a-f0-9]{64})$/m)[1]
  run('configure-build')
  const config = readFileSync(env.GITHUB_ENV,'utf8')
  assert.match(config,/^OFFLOOK_FEED_BASE=https:\/\/offlook\.invalid$/m)
  assert.match(config,/^OFFLOOK_UPDATE_NEXT_PUBLIC_KEY=$/m)
  const testKey = config.match(/^OFFLOOK_UPDATE_PUBLIC_KEY=(.+)$/m)[1]
  assert.notEqual(testKey,production.OFFLOOK_UPDATE_PUBLIC_KEY)
  assert.equal(testKey,rehearsal(env).OFFLOOK_UPDATE_PUBLIC_KEY)
  assert.equal(rehearsal(env).GH_TOKEN,undefined)
  // No nonce must never silently select the production key in either step.
  env.OFFLOOK_TEST_NONCE = ''
  assert.throws(()=>run('configure-build'),/rehearsal nonce/)
  await assert.rejects(publish(env,dir,true),/rehearsal nonce/)
  env.OFFLOOK_UPDATE_SIGNING_KEY = 'unusable'
  run('prepare')
  const nonces = readFileSync(env.GITHUB_OUTPUT,'utf8').match(/^nonce=.+$/gm)
  assert.equal(new Set(nonces).size,2)
  assert.match(buildReleaseNotes({version:'0.3.0'},['macos-arm64','windows-x64']),/Offlook-0\.3\.0-macos-arm64\.dmg[\s\S]*Offlook-Setup-0\.3\.0-windows-x64\.exe[\s\S]*Offlook\.appinstaller[\s\S]*Offlook-0\.3\.0-windows-x64\.msix/)
})

test('msixVersion, inspectMsix, makeAppInstaller, and macOS-only AppInstaller inheritance', async t => {
  assert.equal(msixVersion('0.3.0'), '0.3.0.0')
  assert.equal(msixVersion('65535.0.1'), '65535.0.1.0')
  assert.throws(() => msixVersion('65536.0.0'), /65535/)
  assert.throws(() => msixVersion('1.2'), /Invalid semantic version/)

  const dir = mkdtempSync(join(tmpdir(), 'offlook-msix-'))
  t.after(() => rmSync(dir, {recursive: true}))

  const goodSigned = join(dir, 'good-signed.msix')
  dummyMsix(goodSigned, '0.3.0', true)
  const meta = inspectMsix(goodSigned, '0.3.0', true)
  assert.equal(meta.name, 'surf.afk.offlook')
  assert.equal(meta.version, '0.3.0.0')
  assert.equal(meta.architecture, 'x64')

  const unsignedMsix = join(dir, 'unsigned.msix')
  dummyMsix(unsignedMsix, '0.3.0', false)
  assert.equal(inspectMsix(unsignedMsix, '0.3.0', false).version, '0.3.0.0')
  assert.throws(() => inspectMsix(unsignedMsix, '0.3.0', true))

  const withUpdater = join(dir, 'with-updater.msix')
  dummyMsix(withUpdater, '0.3.0', true, {extras: ['offlook-updater.exe']})
  assert.throws(() => inspectMsix(withUpdater, '0.3.0', true))

  const withBuildJson = join(dir, 'with-build-json.msix')
  dummyMsix(withBuildJson, '0.3.0', true, {extras: ['resources/build.json']})
  assert.throws(() => inspectMsix(withBuildJson, '0.3.0', true))

  const dupCase = join(dir, 'dup-case.msix')
  dummyMsix(dupCase, '0.3.0', true, {extras: ['Assets/Logo.png', 'assets/logo.png']})
  assert.throws(() => inspectMsix(dupCase, '0.3.0', true))

  const badRoot = join(dir, 'bad-root.msix')
  dummyMsix(badRoot, '0.3.0', true, {rootTag: 'NotPackage'})
  assert.throws(() => inspectMsix(badRoot, '0.3.0', true))

  const badSig = join(dir, 'bad-sig.msix')
  dummyMsix(badSig, '0.3.0', true, {sigHeader: 'NOPE1234'})
  assert.throws(() => inspectMsix(badSig, '0.3.0', true))

  // GitHub Releases latest/download resolves MainPackage Uri to immutable /releases/download/vX.Y.Z/
  const ghFeedBase = 'https://github.com/AFK-surf/offlook/releases/latest/download'
  const ghXml = makeAppInstaller(
    {version: '0.3.0', feedBase: ghFeedBase},
    meta,
    'Offlook-0.3.0-windows-x64.msix'
  )
  const parsedGh = validateAppInstallerXml(ghXml, {feedBase: ghFeedBase, version: '0.3.0'})
  assert.equal(parsedGh.uri, 'https://github.com/AFK-surf/offlook/releases/latest/download/Offlook.appinstaller')
  assert.equal(parsedGh.packageUri, 'https://github.com/AFK-surf/offlook/releases/download/v0.3.0/Offlook-0.3.0-windows-x64.msix')

  // Custom mirror keeps flat feedBase
  const mirrorFeedBase = 'https://releases.example.com/offlook'
  const mirrorXml = makeAppInstaller(
    {version: '0.3.0', feedBase: mirrorFeedBase},
    meta,
    'Offlook-0.3.0-windows-x64.msix'
  )
  const parsedMirror = validateAppInstallerXml(mirrorXml, {feedBase: mirrorFeedBase, version: '0.3.0'})
  assert.equal(parsedMirror.packageUri, 'https://releases.example.com/offlook/Offlook-0.3.0-windows-x64.msix')

  // Reject malformed, mismatched, or element-injected AppInstaller XML
  assert.throws(() => validateAppInstallerXml(ghXml.replace('surf.afk.offlook', 'other.app')))
  assert.throws(() => validateAppInstallerXml(ghXml.replace('https://github.com', 'http://github.com')))
  assert.throws(() => validateAppInstallerXml(ghXml.replace('.msix', '.exe')))
  assert.throws(() => validateAppInstallerXml(ghXml, {feedBase: ghFeedBase, version: '0.3.1'}))
  assert.throws(() => validateAppInstallerXml(ghXml, {feedBase: mirrorFeedBase, version: '0.3.0'}))
  assert.throws(() => validateAppInstallerXml(ghXml.replace('</AppInstaller>', '  <Dependencies />\n</AppInstaller>'), {feedBase: ghFeedBase, version: '0.3.0'}))
  assert.throws(() => validateAppInstallerXml(ghXml.replace('</UpdateSettings>', '    <ForceUpdateFromAnyVersion>true</ForceUpdateFromAnyVersion>\n  </UpdateSettings>'), {feedBase: ghFeedBase, version: '0.3.0'}))

  // macOS-only release inherits Offlook.appinstaller from the same Ed25519-verified Windows release
  const macOnly = fixture(t, {}, false, 'macos-arm64')
  macOnly.env.OFFLOOK_VERSION = '0.3.1'
  macOnly.env.OFFLOOK_BUILD_NUMBER = '215'
  macOnly.env.OFFLOOK_FEED_BASE = ghFeedBase
  execFileSync('python3',['-I','-c',`
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]+'/macos-arm64.zip','w') as z:
    for p in ['MacOS/OfflookDesktop','MacOS/offlook','MacOS/offlook-updater','Resources/build.json']:
        z.writestr('Offlook.app/Contents/'+p,sys.argv[2])
`,macOnly.dir,JSON.stringify(buildInfo(macOnly.env))])
  const prevWinZip = Buffer.from('signed-windows-zip-v030')
  const prevWinFeed = makeFeed({version:'0.3.0',build:210,channel:'stable'},'windows-x64',prevWinZip,macOnly.key)
  const prevRel = {
    id: 30, tag_name: 'v0.3.0', draft: false, prerelease: false,
    assets: [
      {id: 301, name: 'latest-windows-x64.json'},
      {id: 302, name: prevWinFeed.file},
      {id: 303, name: 'Offlook.appinstaller'},
    ]
  }
  const calls = []
  const client = {
    get: path => {
      if (path === 'releases?per_page=100') return [prevRel]
      if (path === 'releases/latest') return prevRel
      if (path === 'releases/assets/301') return prevWinFeed
      return null
    },
    getBytes: path => {
      if (path === 'releases/assets/302') return prevWinZip
      if (path === 'releases/assets/303') return Buffer.from(ghXml, 'utf8')
      throw Error('unexpected fetch: ' + path)
    },
    gh: (...args) => calls.push(args)
  }
  const summary = await publish(macOnly.env, macOnly.dir, false, client)
  assert.ok(summary.feeds.includes('Offlook.appinstaller'))
  assert.equal(readFileSync(join(macOnly.dir, 'release', 'Offlook.appinstaller'), 'utf8'), ghXml)
  const sums = readFileSync(join(macOnly.dir, 'release', 'SHA256SUMS.txt'), 'utf8')
  assert.ok(sums.includes(createHash('sha256').update(ghXml).digest('hex') + '  Offlook.appinstaller\n'))
  assert.ok(calls[2].some(arg => arg.endsWith('Offlook.appinstaller')))

  // Tampered Offlook.appinstaller in the same release (foreign domain or injected <Dependencies>) fails closed before creating any draft
  for (const badXml of [
    ghXml.replace('https://github.com/AFK-surf/offlook/releases/download/v0.3.0/', 'https://evil.example.com/'),
    ghXml.replace('</AppInstaller>', '  <Dependencies />\n</AppInstaller>'),
  ]) {
    const badClient = {
      get: client.get,
      getBytes: path => path === 'releases/assets/302' ? prevWinZip : Buffer.from(badXml, 'utf8'),
      gh: assert.fail
    }
    await assert.rejects(publish(macOnly.env, macOnly.dir, false, badClient))
  }

  // If the latest verified Windows release has no Offlook.appinstaller, do NOT cross-page inherit an older one
  const noAppInstRel = {
    id: 31, tag_name: 'v0.3.0', draft: false, prerelease: false,
    assets: [
      {id: 301, name: 'latest-windows-x64.json'},
      {id: 302, name: prevWinFeed.file},
    ]
  }
  const olderRelWithAppInst = {
    id: 29, tag_name: 'v0.2.9', draft: false, prerelease: false,
    assets: [{id: 299, name: 'Offlook.appinstaller'}]
  }
  const skipCalls = []
  const skipClient = {
    get: path => {
      if (path === 'releases?per_page=100') return [noAppInstRel, olderRelWithAppInst]
      if (path === 'releases/latest') return noAppInstRel
      if (path === 'releases/assets/301') return prevWinFeed
      return null
    },
    getBytes: path => path === 'releases/assets/302' ? prevWinZip : assert.fail('must not fetch older AppInstaller'),
    gh: (...args) => skipCalls.push(args)
  }
  const skipSummary = await publish(macOnly.env, macOnly.dir, false, skipClient)
  assert.equal(skipSummary.feeds.includes('Offlook.appinstaller'), false)
})
