import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomBytes,verify} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {buildInfo} from './build-info.mjs'
import {publish,signingKey,makeFeed,platforms,rehearsal,resolvePlatforms,buildReleaseNotes} from './publish-release.mjs'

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
  }
  return {dir,key,env}
}

test('dry run signs both complete ZIPs and checksums both installers without GitHub access',async t=>{
  const {env,dir,key} = fixture(t,{},true)
  const summary = await publish(env,dir,true,{get:assert.fail,gh:assert.fail})
  assert.ok(summary.dryRun)
  assert.deepEqual(summary.platforms,platforms)
  assert.deepEqual(summary.installers,['Offlook-0.2.0-macos-arm64.dmg','Offlook-Setup-0.2.0-windows-x64.exe'])
  const sums = readFileSync(join(dir,'dry-run','SHA256SUMS.txt'),'utf8')
  const macDmgHash = createHash('sha256').update(readFileSync(join(dir,'macos-arm64.dmg'))).digest('hex')
  const winExeHash = createHash('sha256').update(readFileSync(join(dir,'windows-x64-setup.exe'))).digest('hex')
  assert.ok(sums.includes(macDmgHash+'  Offlook-0.2.0-macos-arm64.dmg\n'))
  assert.ok(sums.includes(winExeHash+'  Offlook-Setup-0.2.0-windows-x64.exe\n'))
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
    assert.equal(summary.installers.length,1)
    assert.equal(summary.archives.length,1)
    assert.equal(summary.feeds.length,1)
    const expectedInstaller = target==='windows-x64' ? 'Offlook-Setup-0.2.0-windows-x64.exe' : 'Offlook-0.2.0-macos-arm64.dmg'
    const expectedZip = target==='windows-x64' ? 'Offlook-0.2.0-windows-x64-build200.zip' : 'Offlook-0.2.0-macos-arm64.zip'
    assert.deepEqual(summary.installers,[expectedInstaller])
    assert.deepEqual(summary.archives,[expectedZip])
    assert.deepEqual(summary.feeds,['latest-'+target+'.json'])
    const notesIdx = calls[0].indexOf('--notes') + 1
    assert.ok(calls[0][notesIdx].includes(expectedInstaller))
    assert.equal(calls[0][notesIdx].includes(target==='windows-x64'?'.dmg':'Setup-'),false)
    const sums = readFileSync(join(dir,'release','SHA256SUMS.txt'),'utf8').trim().split('\n')
    assert.equal(sums.length,2)
    assert.ok(sums[0].endsWith('  '+expectedInstaller))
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
  assert.deepEqual(summary.installers, ['Offlook-Setup-0.2.1-windows-x64.exe'])
  assert.deepEqual(summary.archives, ['Offlook-0.2.1-windows-x64-build211.zip', 'Offlook-0.2.0-macos-arm64.zip'])
  assert.deepEqual(summary.feeds, ['latest-windows-x64.json', 'latest-macos-arm64.json'])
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
  assert.match(buildReleaseNotes({version:'0.3.0'},['macos-arm64','windows-x64']),/Offlook-0\.3\.0-macos-arm64\.dmg[\s\S]*Offlook-Setup-0\.3\.0-windows-x64\.exe/)
})
