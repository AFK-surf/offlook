import {readdirSync, readFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {setTimeout as sleep} from 'node:timers/promises'

export const PUBLISHER = 'Open Source Developer Peng Xiao'
export const publisher = env => env.OFFLOOK_WIN_SIGN_PUBLISHER?.trim() || PUBLISHER

export function validatePE(file) {
  const bytes = readFileSync(file)
  const offset = bytes.length >= 64 ? bytes.readUInt32LE(60) : -1
  if (offset < 64 || offset + 26 > bytes.length || bytes.readUInt16LE() !== 0x5a4d ||
      bytes.readUInt32LE(offset) !== 0x4550 || ![0x10b,0x20b].includes(bytes.readUInt16LE(offset+24))) {
    throw Error('Invalid PE file ' + file)
  }
  return file
}

export function scanPE(dir) {
  const files = []
  for (const entry of readdirSync(dir, {withFileTypes:true, recursive:true})) {
    if (!entry.isFile() || !/\.(exe|dll)$/i.test(entry.name)) continue
    files.push(validatePE(join(entry.parentPath, entry.name)))
  }
  if (!files.length) throw Error('No PE files found')
  return files.sort()
}

export function resolveTargets(args) {
  if (args[0] === '--files') {
    const files = [...new Set(args.slice(1).map(f => validatePE(resolve(f))))].sort()
    if (!files.length) throw Error('Expected at least one PE file after --files')
    return files
  }
  if (args.length !== 1) throw Error('Use --require-signing or --verify with a directory or --files <pe...>')
  const dir = resolve(args[0])
  const files = scanPE(dir)
  for (const name of ['offlook.exe','offlook-cli.exe','offlook-updater.exe']) {
    if (!files.includes(resolve(dir,name))) throw Error('Missing ' + name)
  }
  return files
}

export function credentials(env) {
  const user = env.CERTUM_SIMPLYSIGN_USER?.trim()
  let seed = env.CERTUM_SIMPLYSIGN_TOTP_SECRET?.trim()
  if (!user || user.includes('|') || !seed) throw Error('Certum SimplySign credentials required')
  if (/^otpauth:/i.test(seed)) {
    try { seed = new URL(seed).searchParams.get('secret') || '' }
    catch { throw Error('Invalid TOTP URI') }
  }
  seed = seed.replace(/[\s-]/g,'').toUpperCase()
  if (!/^[A-Z2-7]+=*$/.test(seed)) throw Error('Invalid TOTP seed')
  return user + '|' + seed
}

export function childEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) =>
    !/^(CERTUM_|OFFLOOK_|MAC_DEVELOPER_|MACOS_|ASC_|PSModulePath|KEYCHAIN_)|_(TOKEN|ACCOUNT_ID)$/i.test(k)))
}

export function verify(files, env = process.env, run = spawnSync) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$rows = foreach ($file in ($env:VERIFY_FILES | ConvertFrom-Json)) {',
    '  $s = Get-AuthenticodeSignature -LiteralPath $file',
    "  [pscustomobject]@{ status=[string]$s.Status; timestamp=[bool]$s.TimeStamperCertificate; publisher=$s.SignerCertificate.GetNameInfo('SimpleName', $false) }",
    '}',
    'ConvertTo-Json -Compress -InputObject @($rows)'
  ].join('\n')
  const result = run('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',
    Buffer.from(script,'utf16le').toString('base64')], {
    env:{...childEnv(env), VERIFY_FILES:JSON.stringify(files)}, timeout:60000, encoding:'utf8'
  })
  if (result.status !== 0) throw Error('Get-AuthenticodeSignature failed')
  const rows = JSON.parse(result.stdout)
  if (!files.length || !Array.isArray(rows) || rows.length !== files.length) throw Error('Incomplete signature report')
  rows.forEach((row,i) => {
    if (row.status !== 'Valid' || row.timestamp !== true || row.publisher !== publisher(env)) {
      throw Error('Invalid signature, timestamp or publisher for ' + files[i])
    }
  })
}

export async function sign(files, env = process.env, run = spawnSync, wait = sleep) {
  const pass = credentials(env)
  if (!env.OFFLOOK_JSIGN_JAR || !files.length) throw Error('Expected Jsign 8.0 jar and PE files')
  // One SimplySign session for the whole batch. Replace partial results on retry.
  for (const delay of [0,35000,70000]) {
    if (delay) await wait(delay)
    const args = ['-jar',env.OFFLOOK_JSIGN_JAR,'--storetype','CERTUMCLOUD','--replace',
      '--storepass','env:OFFLOOK_JSIGN_PASS','--alg','SHA-256','--tsmode','RFC3161',
      '--tsaurl','http://time.certum.pl,http://timestamp.digicert.com','--tsretries','3',...files]
    const result = run('java',args,{env:{...childEnv(env),OFFLOOK_JSIGN_PASS:pass},timeout:150000})
    if (result.status === 0) return verify(files,env,run)
    // The provider's errors can echo credentials.
    console.warn('Jsign failed with exit code', result.status)
  }
  throw Error('Certum signing failed after three attempts')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2)
  const files = resolveTargets(rest)
  if (mode === '--verify') verify(files)
  else if (mode === '--require-signing') await sign(files)
  else throw Error('Use --require-signing or --verify with a directory or --files <pe...>')
}
