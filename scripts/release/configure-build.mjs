import {appendFileSync,writeFileSync} from 'node:fs'
import {rehearsal} from './publish-release.mjs'

if (process.env.PUBLISH === 'true') {
  if (process.env.OFFLOOK_TEST_NONCE) throw Error('Unexpected rehearsal in production')
  const {OFFLOOK_GOOGLE_CLIENT_ID:google, OFFLOOK_GOOGLE_CLIENT_SECRET:secret, OFFLOOK_MICROSOFT_CLIENT_ID:microsoft} = process.env
  if (!/^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(google || '') ||
      !/^GOCSPX-[A-Za-z0-9_-]+$/.test(secret || '') ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(microsoft || '')) {
    throw Error('Missing or invalid desktop OAuth configuration')
  }
  writeFileSync('cmd/mail_app/src/desktop_oauth.pion',
    `let GOOGLE_DESKTOP_ID : String = "${google}"\n` +
    `let GOOGLE_DESKTOP_SECRET : String = "${secret}"\n` +
    `let MICROSOFT_DESKTOP_ID : String = "${microsoft}"\n`)
} else {
  const test = rehearsal(process.env)
  for (const name of ['OFFLOOK_UPDATE_PUBLIC_KEY','OFFLOOK_UPDATE_NEXT_PUBLIC_KEY','OFFLOOK_FEED_BASE']) {
    appendFileSync(process.env.GITHUB_ENV,name+'='+test[name]+'\n')
  }
}
